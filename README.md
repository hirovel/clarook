# Clarook

**See your context. Shape what comes next.**

Clarook is a terminal AI agent for inspecting API exchanges, editing context and configuring how your agent works.

- **See what the model sees.** Inspect request bodies, responses, returned reasoning and tool results.
- **Change what comes next.** Edit or exclude context inside the terminal while keeping the original history.
- **Build your agent.** Choose models, tools, skills and strategies, then save your setup as a preset.

![Clarook setup: independently configurable components](assets/clarook-setup.png)

Configure each component in `/settings`, for the current session or as a saved default.

[中文](README.zh-CN.md) · [Changelog](CHANGELOG.md)

## Getting started

Install Clarook:

```sh
npm install -g clarook@latest
```

Requires Node.js 22.19+.

Start it in your project directory:

```sh
clarook
```

On first launch, choose a provider, enter your API key, then select a model and its scope.

Type a task and press Enter to send it. Esc interrupts the turn; `/quit` exits.

Inside Clarook, use `/help` for commands and keyboard shortcuts, and `/settings` for configuration.

Menus use arrow keys to select, Enter to confirm and Esc to go back. Settings show their actions below the list; use ←→ to select one.

Run `clarook --help` for startup options and `clarook --version` for the installed version.

When input or output is not a terminal, `clarook` runs one turn and exits, the same as `clarook once`: `git diff | clarook "Review this change"` or `clarook "Summarize this repository" > summary.txt`. Piped input is placed before the task text in the same message; with no task text, the piped input is the task. `clarook tui` forces the terminal UI.

Clarook lets Node keep compiled code in its compile cache so later starts are faster. Set `NODE_DISABLE_COMPILE_CACHE=1` to turn that off, or `NODE_COMPILE_CACHE` to choose the directory.

To update to the latest release, close Clarook and run:

```sh
clarook update
```

It asks npm for the latest stable release and, when that is newer, runs `npm install -g clarook@VERSION` with that exact version. `--force` reinstalls the current version. `clarook update --packages` updates every declared package, `clarook update SOURCE` updates one, `clarook update --models` refreshes the model catalog from models.dev now, and `--all` does all three. If Clarook was installed by another package manager, set `selfUpdateCommand` in the config to an argv array, for example `["mise", "use", "-g", "npm:{packageName}@{version}"]`; `{packageName}`, `{version}` and `{installSpec}` are filled in. A source checkout is not updated this way; update it with git. If npm cannot be reached, nothing is changed.

After a successful update, `clarook update` prints the changelog sections for the versions it moved across.

Clarook makes two connections on its own: the release check at startup and a daily background refresh of the model catalog. Set `offline` (or pass `--offline`) to stop both; the cached or built-in catalog is used instead. Model requests, tools and commands you run yourself still use the network.

To run without a global installation, use `npx clarook@latest`.

A prebuilt package is also available in [GitHub Releases](https://github.com/hirovel/clarook/releases): `npm install -g https://github.com/hirovel/clarook/releases/latest/download/clarook.tgz`.

An install from the npm registry gets pinned dependencies: the package carries an `npm-shrinkwrap.json`, so every dependency, direct or transitive, is installed at the exact version and checksum Clarook was tested with. `clarook update` installs the same way. npm applies that file only to registry installs; installing the release tarball by URL or from a file pins the direct dependencies only.

Clarook checks for updates after startup and shows a manual update command. Disable the check in saved defaults with `/settings checkUpdates`, or start with `--no-check-updates`. `/help update` shows update instructions.

## Using Clarook

### Inspect API exchanges

Ctrl+R opens requests in order. Select a request in the transcript with Shift+PgUp/PgDn, then press Ctrl+R to open its received content directly. Inspect sent messages, tool definitions, captured HTTP JSON, replies, returned reasoning and original tool output. In the sent and received views, use ↑↓ to select a block, Enter to expand it and PgUp/PgDn to page through its contents. Saved bodies, reconstructed views and missing records are labeled separately. The captured HTTP JSON opens with a request layout: one line per field of the request in the order sent, with its size and what it carries, so you can see which field holds the system prompt, the tool definitions and each message. The session directory and environment facts, which Clarook adds as a user-role message after the tool definitions, are labeled as added by Clarook in every view.

The event history saves full tool declarations for the first ordinary request, whenever they change, and when a complete observation restores the current catalog's missing evidence. Unchanged, known catalogs share the previous snapshot. A restored snapshot applies to later requests, not earlier gaps. Historical definitions remain inspectable after reload without optional recording attachments; older requests without sufficient evidence are labeled unavailable. These snapshots stay in the local history and do not add messages to the model input.

The received view includes replacement previews for `edit` and submitted content for `write`, alongside the tool's result state. Complete arguments remain available. These previews describe submitted text, not full-file snapshots.

### Edit context

From the main input, press Ctrl+G to edit the unsent draft in your external editor. Set `defaults.externalEditor` or pass `--external-editor "code --wait"`. Clarook falls back to `VISUAL`, then `EDITOR`, then nano (Notepad on Windows). Closing the editor successfully brings its text back to the draft with your attached images. An editor error leaves your draft intact.

In Ctrl+E, highlight a message and press `e` to edit. If a tool result contains several text blocks and images, choose the text block you want. Saving or cancelling returns to the same list so you can continue editing.

Use `/session tree` to browse routes by role and content. Preview a position's input without stopping work or sending a request, select a route while idle, or explicitly choose **Stop and switch** during work. The same log retains both routes, and successful selection survives a restart without another prompt. System and message revisions, exclusions, compaction, plans and inherited context follow the selected route; current model, effort, tools and session directory stay selected. Only complete tool exchanges can be selected. An explicit unknown response completes the exchange without confirming execution. Kernel integrations use `Agent.selectHistory(eventIndex)` while idle. Choose **Summarize and switch** in the tree to carry findings from the departing route into the target. It uses the current model and effort, records known usage once, and switches only after a complete summary; cancellation or failure keeps the source route. Ordinary selection makes no model request. The original route stays in the log. Summary text can be edited or excluded with Ctrl+E. **Filter view** narrows the tree to all nodes, nodes without tool results, user messages, or labeled nodes. Filters only affect the open view. Native source windows cannot be summarized as text; ordinary selection remains available. Kernel integrations use `Agent.summarizeHistory(eventIndex)` for this explicit action.

Use Ctrl+R to inspect past requests and Ctrl+E to review the current projected context. The draft is excluded; sending may compact history or append context. Edit active system instructions, messages and tool results in the internal editor. Mixed tool results open a block list: edit one text block while other text and images keep their positions. Images show their format, byte count and name. Exclude messages, restore edited text, or rewind context to an earlier step. Original content and edit records remain available for comparison. Edits to summarized or cleared content and rewinds across a summary are refused because they would not produce the promised input. Retry selects an assistant reply from the active context.

The context list identifies messages by role and content, with token estimates and status. Source event numbers remain in message details and Events for tracing; editing and navigation do not require memorizing them.

System instructions keep each section's identity, text, source and enabled state in the event history. Select the system row in Ctrl+E, press Enter to open its sections, then use `e` to edit a section or Enter to switch it on or off. `a` adds or edits Custom instructions, including when the system is empty. `/edit N system` opens the same list; `/edit N system SECTION_ID [text]` edits a specific section. Disabled sections keep their text across restarts. Initial instructions are generated once. Ordinary continuation, history resume and skill discovery preserve the saved document, including your edits to Skills. Comparisons include identities, sources, enabled state and deleted or disabled text. Literal system instructions appear as an editable Custom section. The current/defaults setup operation explicitly rebuilds the composition from the selected settings.

Excluding history also marks the changed prefix for Anthropic's existing conservative thinking-replay policy: earlier blocks stay eligible, later historical blocks are omitted from the request. Recorded content remains inspectable. Chat reasoning keeps its configured replay behavior.

Known tool-definition changes omit earlier signed Anthropic thinking before sending. Blocks produced from the cleaned input can be replayed while definitions stay stable and the existing model and context-edit checks allow it. Returning to a previous definition does not restore omitted blocks. Original records remain available.

Replay restrictions are saved as separate events, distinguishing blocks disabled for future input from blocks omitted from the current context. Inspect them in Events under Kernel or Changes. Failed requests and session copies retain these restrictions; original replies and earlier request inputs remain intact.

Legacy requests without complete tool-definition evidence retain their original signed blocks under the existing model and context-edit checks. Missing evidence alone does not invalidate them. Current declarations do not prove historical definitions, and replay eligibility does not depend on optional recordings. Server acceptance is not verified locally.

Model summary and Pipeline keep the model-generated summary without an extra file-call appendix by default. Enable `/settings compactionAppendCallPaths on` or `--compaction-append-call-paths true` to append read and write/edit paths from original call arguments. Structured summary always keeps its cumulative inventory. Changes affect future compactions, not existing summaries. Original call history stays in the session log; path lists do not prove execution success.

Compaction comparisons show the effective context before the whole compaction, including edits, exclusions, earlier summaries and previously cleared results. Messages retained in the resulting context, such as the protected session directory, are excluded from the replaced-message list and its totals. Ctrl+E uses the same content. A pipeline can change this input before its summary call; inspect the summary request separately for that call's input. Raw originals remain in Events. Source text displays terminal controls as visible escapes. In `replay --compaction N --json`, `covered` and `cleared` contain effective messages; the corresponding `*Indices` identify their source events.

Input comparisons separate document changes, unchanged message text, complete tool definitions and provider-dependent replay state. System edits show the first text difference within a section when its recorded identity matches. Captured HTTP bytes and JSON structure are compared separately; missing captures remain unknown. These differences do not prove cache reuse. Reported cache usage stays separate.

Each action states whether it changes the next input, sends a request immediately or creates a session file. After sending, inspect the captured request in Ctrl+R to check what was actually sent. Intervening log records appear in folded rows; select one and press Enter to inspect them.

While work is running, Enter queues steering input and Alt+Enter queues a follow-up for the end of the current turn. After an eligible main-provider failure, the original error remains visible and undelivered, unpaused input can start a new activity. Cancellation, step limits and terminal failures outside that handoff leave undelivered input paused. Already paused messages stay paused; a new question does not send them. Use `/session inputs` to edit, remove or explicitly continue them. `steeringMode` and `followUpMode` independently select `one-at-a-time` (both defaults) or `all` messages at each eligible boundary. Configure them in `/settings`, saved defaults, `--steering-mode` or `--follow-up-mode`. These control quantity; the existing `steering: step|turn` controls timing. Eligible steering messages take priority over follow-ups. Delivering one at a time can add model round trips; it is not a speedup algorithm.

Context estimates include the current tool definitions when no valid API measurement is available. A valid measurement already includes tools and is extended by newly added messages. Model changes, recorded tool changes and new images invalidate that baseline. Local estimates leave image tokens, private replay data and provider framing unmeasured; historical API usage remains available for comparison.

When complete declaration history is available, context estimates and automatic compaction compare the active tool names, descriptions and parameters with the measured request. Same-name MCP updates are detected before a new snapshot is saved. A valid measurement for the current declarations takes over without counting tools twice.

Interrupted replies keep their reported usage for inspection, but do not provide a complete context baseline. Forked children start their own measurement scope. Custom assembly requests estimate their actual message text; their measurements do not carry over to the standard projection. Automatic compaction still checks the standard projection before custom assembly.

`pnpm checkup <session.jsonl>` reports the observed gap between each stored prediction and the same request's reported input, including a summary of absolute and relative gaps. Its drift check measures stability, not accuracy; missing or interrupted input measurements are excluded from the gap summary.

### Configure your setup

`/settings` separates the current session from saved defaults. Select tools and automatic skills, configure skill directories, model effort and context strategies. Preview status-bar layouts and toggle individual components. Save and load named presets.

The Skills section groups discovery, invocation, automatic range and loading. `/inspect skills` and skill details show prepared body character counts and separate description/body token estimates. These sizes exclude invocation text, arguments and referenced files; use Ctrl+E to inspect current input.

Keep tool definitions stable within a conversation when possible. Put task-specific preferences in messages; edit tool descriptions when you want to change their general guidance. Definition changes may reduce prompt cache reuse. MCP refreshes preserve the relative order of existing tools while applying updated definitions and executors.

Optional cost estimates cover the main session only, excluding child sessions. They use reported tokens and configured or catalog rates and are not a bill. Model calls record returned usage independently of their replies, including known usage returned with failures. Costs use the requesting model and count each request once. Session totals include any usage facts copied with inherited history; parent and child totals cannot be added together as a whole-task bill. One-shot JSON and event-stream summaries report only the current invocation, including when resuming a session.

Skills are discovered in `~/.clarook/skills`, `~/.agents/skills` and `~/.claude/skills` for you, and in `.agents/skills` and `.claude/skills` at the project root. By default the model sees one line per skill (name, description, path) in the system prompt and reads a skill's `SKILL.md` when the task matches; you can also invoke one yourself with `/name your request`. Set `prompt.skills.mode` to `manual` to keep the catalog out of requests. Skills mode, source directories, automatic range and loading method are saved for future session preparation; they leave the current document and tools unchanged. A new session or explicit current/defaults rebuild can use the saved settings. History resume keeps its recorded setup. Initial instructions and runtime skills share one discovery result; runtime resources may be discovered again after a restart without rewriting saved instructions. Skills follow the session's tool approval rules; skill metadata does not grant permissions. MCP tools and JavaScript/TypeScript extensions add capabilities or replace strategies.

MCP tool refreshes use a complete paginated list. Repeated cursors or more than 100 pages reject the refresh and keep the previous catalog. Sessions sharing a connection publish their tool catalogs independently: a local name conflict keeps only that session’s previous catalog and records its diagnostic there; other sessions still update. Closing a stdio connection also cleans up its local pipes and remaining POSIX process group when the direct server has already exited.

MCP tool-call images are returned as ordered image blocks with their bytes saved in the session log. Audio and unsupported image formats use saved artifacts; reusing a tool-call ID does not replace an earlier file.

Servers that advertise resources also register `mcp_resource__<server>__list`, `mcp_resource__<server>__templates` and `mcp_resource__<server>__read`. Listing returns one page; pass `nextCursor` unchanged to continue, including an empty string. Templates describe URI patterns; read sends a concrete URI to that server. A resource-only server connects without implementing `tools/list`. Connecting does not list resource inventories or read their contents.

Resource tools use a separate approval namespace, such as `mcp_resource:docs:read`. An existing `mcp:docs:*` allow or deny rule does not match them; global rules and the selected approval mode still apply. `enabledTools` and `disabledTools` continue to filter remote tool names only. Use `/tools` or `tools.disable` for resource tool names. Long or special server names use a stable encoded segment shared by all three operations; use the exact names shown in `/tools`. All generated MCP tool names are limited to 64 characters. Legal short remote names stay unchanged; longer names use the existing stable hash suffix. Literal allow/deny or disabled-tool rules using old 65–128-character generated names must be updated to the names shown in `/tools`. Remote-name filters (`enabledTools`/`disabledTools`) still match the original server names. Saved history is not rewritten, and child identities retain their original allowed names; a child pinned to a removed long name reports the missing tool instead of silently changing its constraint.

Resource reads preserve the order of text and PNG, JPEG, WebP and GIF images. Other binary content returns a URI, MIME type and byte-count description, not readable file contents. Available raw RPC/output recordings keep the original response; no separate binary artifact is created. OAuth and resource subscriptions remain unsupported.

MCP servers support `exposure: "direct" | "deferred" | "codemode" | "hidden"`. The default is `codemode`: permitted tools stay out of direct declarations and are callable through the script tool. `direct` declares them immediately. `deferred` loads definitions through local `tool_search({ query, limit? })` for the next model request; its default limit is 8. `hidden` tools are neither declared, discovered nor callable from scripts. For example, add these fields to an existing server declaration:

```json
{
  "exposure": "deferred",
  "toolExposure": { "health": "direct", "delete_*": "hidden" }
}
```

`toolExposure` matches the original remote name. Exact names win; otherwise the first matching `*` pattern wins, followed by server exposure. `?` is literal in these rules. Existing remote allow/deny filters and user tool switches still restrict the directory first. Resource tools inherit their server's exposure and retain independent execution approval. A hidden server can expose selected business tools without exposing its resources. Script calls retain the same tool/resource approval rules and the child task’s first tool whitelist.

Search uses local BM25 over names, descriptions, schema fields and namespace metadata; it does not execute a discovered tool, call a model or fetch remote schema references. A guessed deferred name in the same response as `tool_search` cannot execute before the next request. `/mcp` and `/inspect tools` distinguish current declarations, discoverable tools and hidden entries; context estimates use only current declarations. Loading adds definitions and may require an extra model round trip, so it does not guarantee faster tasks.

Selections are branch-local facts in the original journal. Restart, session copies and text/native compaction preserve the selected route's choices without relying on summary text or editable search results. Live hiding, withdrawal and server replacement remove active choices; returning deferred tools require discovery again. Restored names that remain absent at the first request are discarded, so late registration does not resurrect them. Reload preserves selections for definitions that return in time. Children receive the dispatch-time permitted catalogue, including known unloaded deferred names, and retain their first whitelist; later unknown names do not expand it.

The model learns code execution through the `codemode` tool definition in the request, without rewriting saved system text. It submits a JavaScript async function body, calls allowed tools through `tools.<name>(args)`, and sends selected text or images back with `text()` or `image()`. `ALL_TOOLS`, `searchTools`, `describeTool` and `describeNamespace` describe the current script catalogue. Direct calls remain available in `on` mode; `only` hides ordinary direct declarations while keeping model-only coordination tools.

Each script uses a fresh Worker and QuickJS VM. Clarook maintains the execution, source parsing and declaration code locally; it does not depend on the Pi codemode package. Calls use the same argument validation, approval, hooks and execution records as direct tools. Ordered output and partial failures are retained. Nested calls stay in the original session log and the terminal shows their progress; only the outer script result enters model history. Cancellation ends local waiting and marks unconfirmed execution as unknown; completed side effects are not rolled back. Scripts cannot invoke `task`, `tool_search` or `codemode` coordinators.

`codemode.availability` is `auto` by default, enabling the entry for MCP script exposure; choose `on` to enable it without MCP, or `off` to disable it. All nine `codemode.*` settings are listed in `/settings` and Ctrl+K, with matching CLI flags. Defaults are `mode: on`, a 256 MiB VM heap, no script deadline, two live Workers per process, a 60-second FIFO wait, 10,000 estimated output tokens and a 3,000-token inline declaration budget. Process capacity is fixed by the first prepared runtime; restart the process to change it. `// @options: {"timeout_ms":30000,"max_output_tokens":2000}` on the first line adjusts a single run and cannot relax a configured hard deadline. Saved setting changes apply on the next start. Durable execution and native raw-code transport are not included.

Root sessions with codemode enabled and credentials configured for the official OpenAI endpoint automatically get `models.classify`. Discover `gpt-6-luna` with `await models.getAvailableOfType("classifier")`, then pass explicit JSON state, named questions and optional inline images. Each script shares four in-flight slots across classification and image generation. Classification dispatch, outcome and returned usage are visible in the session inspector and counted at the Decisions rate. Cancellation stops local waiting, keeps already printed output and marks unconfirmed requests as unknown. The script selects which answers to print or return. Child tasks do not receive classification access.

A chat model can also serve as a classifier. Mark it in the config with `"classifier": true`, for example `{ "name": "qwen3-4b", "classifier": true }` on a provider with `"protocol": "openai"`; it then appears in `models.getAvailableOfType("classifier")` under its own name. Clarook does not let the model write an answer: for each question it sends one chat completion request limited to a single output token and reads the probabilities the model assigns to the answer labels. This needs an endpoint that returns `logprobs` for chat completions, such as a llama.cpp server. Results have the same shape as other classifiers. Such classifiers do not accept images, a choice with more than 20 options reports zero for the labels beyond the endpoint's top-20 list, and small models may follow instructions written inside the state even though the prompt tells them to treat it as data. Scripts can also list chat models: `models.getModelsOfType("chat")` returns every selectable chat model as `{ type, provider, id, name, api, contextWindow }`, and `models.getAvailableOfType("chat")` returns those whose provider has credentials. Chat models are listed only; scripts cannot run them.

The same root sessions expose `models.generateImages` with `gpt-image-2.6-flare`. Discover it with `await models.getAvailableOfType("image")`. Pass text blocks to generate one 1024×1024 PNG, or add inline PNG, JPEG or WebP reference blocks to edit an image. For a local reference, pass the image block from `await tools.read({path: "reference.png"})` directly. Call `image(block)` to include an output in the session. View saved images with `/session export [FILE.html]`. Scripts leave project files untouched through this operation. The inspector shows image and text usage when the provider supplies the breakdown. If the split is missing, reported token totals remain visible and the image cost stays unknown. Child tasks do not get image generation access.

`store(key, value)` and `load(key)` preserve JSON on the current branch by default (`codemode.store: "branch"`). Successful changes use the original journal and survive compaction, restart and session copies. Forked children inherit the dispatch cutoff and then save independently; other built-in child scopes start empty. Values are not automatically added to model context. `store(key, undefined)` deletes a key, and `load` returns a copy. Select `ephemeral` to keep data within a single script; saved setting changes apply on the next start.

Scripts read a startup snapshot and commit only their changes. Concurrent changes to the same key use the last committed value; this is not transactional storage. Failure, cancellation or an unknown nested outcome before commit saves no changes. An accepted commit remains if result post-processing later fails. Values follow JSON serialization, with a 262,144-character value limit and a 1,048,576-character local VM budget, measured in UTF-16 units; concurrent merges do not provide a branch-wide hard quota.

Use `/settings mcp` or the MCP rows in Settings and Ctrl+K to change server exposure or its JSON `toolExposure` map. Changes update the original user/project declaration, preserve other fields and apply to subsequent requests. Project changes pass the existing digest review before activation; declining review retains current connections while the edited file remains saved. Extension-owned declarations are read-only. CLI flags `--mcp-exposure 'docs=deferred'` and `--mcp-tool-exposure 'docs={"delete_*":"hidden"}'` override effective fields after source precedence, including later registrations; an overridden field is read-only in the running settings screen. These fields are registered centrally and are not copied into `defaults`.

Extensions can register temporary MCP servers before startup or while the session runs:

```js
export default (ctx) => {
  ctx.registerMcpServer("docs", {
    command: "node",
    args: ["/absolute/path/to/docs-mcp.mjs"],
    cwd: ctx.cwd,
  });
  return {};
};
```

Use `ctx.unregisterMcpServer("docs")` to withdraw it, and `ctx.getMcpServers()` to read independent copies of extension registrations and their sources. The same extension can replace its own name; another extension cannot claim it. Configuration-file declarations take precedence, including disabled or skipped project entries. Registration validates and captures the current config shape synchronously; it does not promise a ready connection. `/mcp` shows Connecting, Ready, Failed or Closed and sources; `/resources` also shows shadowed registrations. Registration and browsing make no model request. The old typed `/inspect mcp` section is removed.

A trusted extension may start its MCP process or network connection without a second dynamic-config review. Project-extension trust, the independent `.mcp.json` review and tool/resource execution approvals retain their separate roles. Registrations stay in this runtime, are rebuilt on reload or restart, and do not write connection definitions or credentials into the session log. Tool exposure follows the same configured rules for file and extension registrations. MCP OAuth remains unsupported.

Replacing or withdrawing a server retires its old entry points immediately. A captured call that has not been dispatched fails explicitly; an already-sent call keeps its original connection and can finish while another holder retains it. Closing the last reference can produce an unknown tool outcome; no call is redirected or automatically rerun. Opening attempts are cancelled and late results discarded. Connection failures after live registration appear as Failed without restoring the old address; required startup or initial tool-installation failures still reject candidate preparation.

Children start from their immediate parent's registration snapshot, then run their own extension factory. Subsequent changes stay local. Every dynamic child tool view remains intersected with its first allowed names, including continuation and nested tasks. Idle-tree reload prepares a candidate before replacement; failure keeps the old host, success invalidates old registration methods, and other retained sessions keep their own resources. Cleanup failures retain their connection owner for an explicit retry.

Load a JavaScript or TypeScript extension with `--extension ./release.mjs`. Extensions can return `commands` as well as tools and slots. Commands appear in `/help`, slash completion and Ctrl+K. A command runs while idle with `handler(args, { cwd, log, hasUI, ui })`; arguments are plain text, without automatic attachment, template or shell expansion. Names must be single tokens without whitespace, slashes or control characters. Conflicts with built-ins, templates, skills or another extension fail with both sources shown.

Automatic extensions come from `CLAROOK_HOME/extensions` (normally `~/.clarook/extensions`) and `<session-root>/.clarook/extensions`. Discovery reads flat `.ts`, `.js` and `.mjs` files plus one `index.ts`, `index.js` or `index.mjs` per immediate subdirectory, in that priority order. It does not search ancestors, recurse or read package manifests. Sources load in path order: personal, project, then explicit selections. Automatic references to the same physical file load once; explicit selection takes precedence. Existing explicit duplicates and name conflicts remain errors.

`/settings extensionDiscovery` selects `all` (default), `user` or `off`; the CLI equivalent is `--extension-discovery all|user|off`. Changes apply on the next session preparation. Before importing an untrusted automatic project module, the TUI offers **Trust and remember**, **Skip project extensions** or **Cancel**. Remembered approval belongs to that exact canonical session directory, permits later code versions and is not inherited from an ancestor. It is stored separately from MCP configuration approval in `projectExtensionTrust`; remove the root entry to revoke approval for future preparation. Modules run with Clarook process permissions, including when their flag declarations are read. Noninteractive once mode refuses untrusted automatic project modules and asks you to review them in the TUI first.

Automatic modules are rediscovered during preparation and are not saved as explicit selections. `/resources` shows selected sources and skipped-module diagnostics. Built-in help and explicit-extension help do not discover automatic modules. Each preparation reads module declarations once, then creates separate root and child instances.

Use `/reload` while the current session and its entire task tree are idle to refresh extensions, skills, templates and capability definitions from configuration. It reloads local ESM `.ts`, `.js` and `.mjs` code together with dependencies imported by local paths. CommonJS and package dependency updates require a restart; restarting also releases old ESM records. Other sessions’ background tasks keep their resources.

Reload keeps the same session, route, saved system instructions, loaded skill text, current model/effort, tool switches and selected settings. New saved defaults do not override these choices. New skills become available through slash commands and `/resources`; an index already saved in the system prompt changes only through explicit prompt rebuilding. Text/image drafts remain, pending user input is restored paused and the kernel starts no model call or compaction. Project extension approval and MCP digest review remain independent, with the existing MCP reuse/reconnect rules. A failed candidate keeps the previous host; trusted extension side effects are not rolled back. After activation, old host message, entry and UI actions become unavailable. Root extension startup is notified after activation, including `session_start.reason === "reload"`; child startup remains tied to its actual binding.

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

Register `company/fast` and `company/strong` as physical catalogue models first. The virtual entry needs no credentials of its own. Its `route` may be asynchronous and receives read-only `messages`, `selectedModel`, selected `effort`, `reason` (`user`, `continuation`, `retry`, `direct`), optional `previous`, `failed`, `state`, `nativeSource` and an abort `signal`. Return a physical `provider/model` and optional effort; omitted effort inherits the requested value and physical capabilities clamp it. Virtual-to-virtual and unregistered targets fail. Routes do not introduce automatic fallback or additional HTTP retries.

The selected virtual model remains selected. The interface shows selection → actual model; request/usage facts and cost estimates use the physical provider, model, effort and window. Routing precedes budget checks. Compaction keeps the ordinary request's chosen target; text summaries select an independent `direct` target once for the whole operation. Native compaction keeps the actual source. Pure tool-result clearing needs no route. A pipeline containing a summary may prepare a direct target even if its earlier clearing stage makes a model call unnecessary.

Return JSON `state`, such as `{ phase: "build" }`, to save routing state on the current branch in the original log. Omit it or return `undefined` to keep it; return `null` to clear it. State survives restart, text compaction and session copies. It is accepted before physical dispatch and remains if that request fails. Direct summaries and child selection neither read nor write it. Cancellation ends the local routing wait; late or invalidated results cannot save state or send a request. Handlers must use `signal` to stop their own work.

Default children inherit the actual model and effort that produced the task call. A type explicitly selecting a virtual model routes once using its own prepared context; its real model and effective effort are then fixed in the existing child identity for continuation and default nested tasks. Custom scopes run once and receive the parent's actual model. Parent routing state is not inherited. Custom native Providers must declare their non-sensitive `nativeSource` to replay a native window; protocol, provider, endpoint fingerprint and model must all match. Mismatches fail before network activity and keep the opaque window. `ctx.unregisterVirtualModel(provider, id)` follows the existing extension ownership and generation rules; removing the selected virtual entry leaves it explicitly unavailable.

Each loaded extension has one session context: `cwd`, immutable `log`, `getFlag(name)`, `hasUI`, `ui`, `sendMessage`, `appendEntry`, `registerProvider`, `unregisterProvider`, `registerVirtualModel`, `unregisterVirtualModel`, `registerMcpServer`, `unregisterMcpServer` and `getMcpServers`. The UI facade can be captured in the factory and becomes available when that session's TUI attaches. It stays alive after a command finishes. Each root or child runtime owns its own extension instances. Background and once-mode instances have no UI.

`select`, `input`, multiline `editor` and `custom` return `undefined` on cancellation; `confirm` defaults to No and returns `false`. Single-line input accepts an empty string; its second argument is a hint. Dialogs nest and restore the previous focus. Detaching or stopping the view settles pending UI requests, disposes components and discards late factories or redraw callbacks. With no UI, prompts return their cancellation value, getters return empty/default values and setters do nothing; custom factories do not run. `notify` changes only the local screen and makes no request or event.

`ui.setWidget(key, linesOrFactory, { placement: "aboveEditor" | "belowEditor" })` and `setStatus(key, text)` replace resources owned by that extension; `undefined` removes them. `setHeader`, `setFooter` and `setEditorComponent` accept component factories or `undefined` to restore the default when the caller owns the slot. Factories receive `{ tui, theme, editorTheme, keybindings, requestRender }`; custom editors implement Clarook's `EditorComponent` (`render`, `handleInput`, `getText`, `setText`). Switching editors preserves the draft, images, submission and change callbacks. `setEditorText`, `getEditorText`, `pasteToEditor`, autocomplete wrappers, terminal-input listeners, working text/indicator visibility, hidden-thinking labels, terminal titles and tool expansion use the same live view. UI state is transient. Dynamic theme loading is not provided.

`await ui.custom((view, done) => component, options)` supports synchronous or asynchronous component factories, nested inline UI and overlays (`{ overlay: true, overlayOptions, onHandle }`). Call `done(result)` to finish; Esc cancels. A component implements `render(width)` and `invalidate()`, with optional `handleInput(data)` and `dispose()`. The host catches factory, render, invalidation, input and disposal errors and restores a usable default. Extensions run in the same process and retain their operating-system permissions.

Return `shortcuts: [{ key: "alt+y", description, handler(ctx) }]` to add a local action. Core shortcuts and duplicate extension keys cannot be overridden. Shortcuts appear in help and Ctrl+K and run only while the normal editor has focus; repeated presses do not reenter a pending handler. Declare custom boolean/string CLI flags through the module's named `export const flags = { ... }`, before the default factory. Read their resolved value through `ctx.getFlag`. Configured `extensionOptions`, `/settings extensionOptions` and flag entries in Ctrl+K use the same registered setting; changes apply to the next session.

Commands may provide `getArgumentCompletions(prefix)`, returning `{ value, label, description? }` candidates or `null`, synchronously or through a Promise. The prefix is everything after the first command space up to the cursor; `value` replaces that entire prefix and preserves text after the cursor. Completion changes the draft without running the command. Empty results stay empty, errors leave the draft intact, and a cancelled query stops waiting locally so a slow callback cannot block later Tab requests. The callback has no cancellation signal; its own work can continue. Existing `@file` completion takes priority.

For direct noninteractive calls, `commandContext({ cwd, log })` from `dist/cli/extensions.js` supplies deterministic noUI values. The `once` CLI does not interpret slash commands. Loaded commands use their owning session's context; injecting another context cannot borrow a different session's UI.

Extensions can also return `onInput(event, { signal })`, synchronously or through a Promise. `event` contains `text`, read-only `images`, `source` (`interactive`, `once` or `rpc`) and the initial `mode` (`idle`, `steer` or `followUp`). Handlers run in extension load order. Return `undefined` or `{ action: "continue" }` to keep the text, `{ action: "transform", text }` to pass new text to the next handler (add `images` to replace the attached images; each must match its declared MIME type), or `{ action: "handled" }` to end the chain without a user message or model request. Tool slots keep their existing replacement rules.

Return `onUserShell({ command, cwd, excludeFromContext }, { signal })` to take over the user's own shell commands (`!command` in the terminal, `bash` over RPC). `{ action: "handled", result: { content, isError, status } }` records that result and nothing runs locally; `undefined` or `{ action: "continue" }` passes the command on. If a handler throws or returns a malformed result, the command is recorded as failed and is not run locally either. The journal records which extension supplied a result. Cancelling ends the wait even if a handler ignores its signal, and a late result is discarded; the same holds for `onProviderRequest`.

Return `onProviderRequest({ url, headers, body }, signal)` to rewrite every provider request before it is sent: ordinary turns, summaries and native compaction, for all three protocols. Return the `headers` and/or parsed `body` to use; handlers run in load order and each sees the previous result. Credential headers such as `authorization` and `x-api-key` are not passed to the handler and cannot be replaced; register a provider to use different credentials. The inspector and recordings show the rewritten body, the one actually sent. If a handler throws, the request fails and is not sent or retried. `onProviderResponse({ url, status, headers })` observes each response as its headers arrive.

Return `onStream(update)` to observe generation as it happens: `attempt/start`, `attempt/end`, `text/delta`, `reasoning/delta`, and `tool/start`, `tool/delta`, `tool/end` for tool arguments. These are the same updates the host receives. Committed results still arrive through `onEvent`. To replace a reply as it ends, call `ctx.session.editMessage` from `onEvent`; the original stays in the journal.

Return `transformMarkdown(text, { surface })` to change how an assistant reply is displayed in the terminal before Markdown rendering; `surface` is `"assistant"`. Transforms run in load order. They affect display only: the journal, copied text and model context keep the original. A transform that throws is skipped.

Return `onContext(messages, { events })` to transform the messages of each ordinary request, system message included. Handlers run in load order and each receives the previous result; return a new array to replace it or `undefined` to leave it. The change affects only the request: the journal is untouched and the inspector still reconstructs what was sent. Handlers are synchronous, because request preparation and the compaction budget must see the same input; prepare anything asynchronous in the `agent_start` lifecycle notification, which is awaited before the run. A handler that throws fails that request. A sub-agent session runs its own instance of the extension, so its requests go through that instance's `onContext`, `onProviderRequest`, `onProviderResponse` and `onStream`, not the root's. A handler can run more than once per request, because budget checks read the same result. A handler that throws ends the run; the failure is recorded as an `ext/event` from `extensions` with kind `context-error`, naming the extension.

A tool's `execute(args, ctx)` can call another tool with `ctx.invokeTool(name, args, signal?)`. The nested call goes through the same validation, approval and recording as a call from the model, and is attributed to the calling tool.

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

`ctx.session` reads and controls the current session. `isIdle()`, `hasPendingMessages()`, `signal()`, `getModel()`, `getThinkingLevel()`, `getSessionName()`, `getActiveTools()`, `getAllTools()`, `getCommands()`, `getSystemPrompt()`, `getContextUsage()` and `getSettings()` (the settings the session was prepared with) read existing state. `waitForIdle()` resolves when work ends, `abort()` interrupts it and `compact(instructions?)` runs a manual compaction while idle. `setModel(provider, id)` (root session, idle only), `setThinkingLevel(level)`, `setSessionName(name)` and `setLabel(position, label)` leave the same journal records as the corresponding terminal actions, so `onEvent` observes them. `setActiveTools(names)` (root session) keeps only those tools available through the host's own tool switches, and `shutdown()` asks the host to exit normally. `editMessage(position, text)` rewrites a message the way a context edit in the terminal does: the original stays in the journal and the next request uses the new text. Call it from `onEvent` on an `assistant/message` to replace a reply as it ends. `sendUserMessage(text, { deliverAs? })` speaks for the user: while work is running it queues and requires `deliverAs: "steer"` or `"followUp"`; while idle it starts a turn under the same rule as `triggerTurn`. The journal records which extension sent it. The text is sent literally, without template or skill expansion. After the extension's session ends these calls throw. `sendUserMessage(text, { deliverAs?, images? })` accepts images; each must match its declared MIME type, as for `onInput`, and an invalid image rejects the whole message. `getSystemPromptOptions()` returns the frozen inputs of the system prompt: `cwd` and the ordered `sections` (`id`, `name`, `text`, `enabled`, `source?`), including later context edits. In a command context, `navigateTree(position, { summarize?, instructions?, replaceInstructions?, label? })` passes summary instructions and a label; they apply only with `summarize: true`, and a `direct` result from `onBeforeOperation` overrides them field by field. Session-replacing command entries accept callbacks. `ctx.newSession({ setup, withSession })` runs `setup(seed)` once after the operation is accepted and before the current session is torn down; `seed.appendMessage`, `seed.appendEntry` and `seed.setSessionName` are written to the new session after its initial facts and before any request. If `setup` throws, the current session stays and no session file is created. `withSession(ctx)`, also on `ctx.switchSession(file, { withSession })` and `ctx.fork(position, { withSession })`, runs after the replacement with the same extension's command context in the new session; the old context is inactive by then. An error thrown inside `withSession` reaches the caller and does not undo the switch. The terminal and RPC hosts behave the same. While a tool runs it can report partial results through `ctx.onUpdate({ content })`; extensions receive these as `tool/progress` updates in `onStream` (`callId`, `name`, `content`, and `parentCallId` for a call made by another tool), and RPC clients receive them in the existing `stream` event. Partial results are temporary display data: they are not saved to the session, not sent to the model, and never change the final result; updates sent after the tool returns or is interrupted are dropped, and a sub-agent's updates go to its own extension instance. The SDK host loads extension modules without session actions, so `ctx.session`, `registerTool` and `sendMessage` throw `Extension session is inactive` there.

`ctx.registerTool(tool)` adds or updates one of the extension's own tools after the session is prepared, and `ctx.unregisterTool(name)` withdraws it; the model sees the change on its next request. A name already used by a built-in tool or another source is refused, and an extension's registrations are withdrawn when it is released. Return startup tools from the factory as before. `ctx.events.emit(channel, data)` and `ctx.events.on(channel, handler)` (which returns an unsubscribe function) carry in-process signals between extensions of the same session. They are not written to the journal; a failing subscriber is recorded and does not stop the others.

A command handler receives the extension's own context plus session control: `newSession()`, `switchSession(file)`, `fork(position)` (a user-message position; the new session holds the route before it), `navigateTree(position, { summarize? })` and `reload()`. Each resolves with `{ cancelled }`, except `reload()`. They use the host's own switching, so extension vetoes and busy checks apply. `reload()` is terminal-only. After a successful switch the old session's extension instance is released; stop using the old context.

Interruption sets the run's cancellation signal before notifying pending-input or event observers. Reentrant interruption of that stopping run is ignored, and input queued during cancellation stays paused.

Context management offers two text-summary flows. **Structured summary** (`summary`, the built-in default) follows the checkpoint algorithm from pi at `7d073328`: legal recent-message cuts, separate initial/update prompts, and up to two requests when splitting a long active turn. It can summarize the first user message. The default keeps about 20,000 recent tokens, reserves 16,384 context tokens and inherits the provider output limit. **Model summary** (`llm`) remains optional: it uses one request and keeps the first user message. In `/settings`, choose the **Structured summary** composition to apply all its settings together. Explicit flags, saved settings and restored session choices still take precedence over the built-in default. Select the `checkpoint` template for the built-in protocol; the former `pi` template identifier is rejected. A custom `.md` template replaces the history and active-turn instructions.

Model summary sends eligible older tool text without an additional prefix limit. Structured summary sends only the first 2,000 characters of each older tool result to the summarizer; later rules or diagnostic details can be lost before the model sees them. Retained recent exchanges stay complete. Clearing old output preserves an unknown execution outcome and its possible-side-effects warning, while removing the detailed output. Original events remain available for inspection.

Composition details show the actual prompts, fixed source and unported behavior. Codex, ZCode and OpenCode text compositions remain adaptations of the generic flow, not their full runtimes. Original events remain available for debugging and recovery. Loaded skill bodies have no special retention in these strategies and can lose detail during summarization. Cache routing and overflow recovery remain Clarook's own.

Choose `native` in `/settings compaction` or use `--compaction native` to call the provider's independent `/responses/compact` endpoint. The provider must expose this capability; failures do not automatically switch to a text summary. The original event log stores the complete returned window, covered-history position and exact source binding. After compaction, total context size is unknown until an ordinary response supplies usable usage; Clarook continues with the window instead of estimating its ciphertext or immediately compacting again. Existing one-time overflow recovery still applies. Current system instructions remain separate, and the window is visible in context and request inspection. Text-summary templates, preservation budgets and generation effort do not control the native endpoint. Covered history stays read-only; switching provider/model or returning to text summaries does not silently reconstruct it. Structured text summary remains the built-in default; native compaction is an explicit choice.

If existing context changes while a compaction strategy is waiting, Clarook discards the outdated candidate and keeps the current revision. New messages appended during the wait remain outside that candidate's coverage; request and recording metadata do not invalidate it.

Automatic checks use the actual assembled request and current tool declarations. Added text can trigger a compaction attempt; a shorter custom input avoids compaction based only on hidden history. After waiting for a compaction strategy, Clarook prepares again so new messages and tool changes are included, even when no candidate was applied. Temporary assembly text is not added to saved summaries or native windows.

Built-in summaries inherit the current session's reasoning effort. If none is selected, the provider configuration applies; summaries do not automatically switch to low or off. Explicit per-call effort wins over conflicting passthrough settings.

Automatic compaction checks before requests and after a naturally completed turn by default. Set `compactionTiming` to `before-request` in `/settings`, or use `--compaction-timing before-request`, to check only before requests. Manual and Remind modes do not gain automatic calls. A post-turn summary failure preserves the completed answer and reports the error; it does not rerun the task or its tools. New input received while summarizing follows the existing steering rules.

Summary-purpose requests in the built-in adapters fix the selected model and input, remove tool and remote-context entry points, and omit active cache-write configuration. This does not disable provider-managed automatic caching. Documented search-only Chat models cannot provide a tool-free summary and are rejected for that purpose.

Summary requests use the same independent return records, even if the summary is later rejected, interrupted or superseded. Operation totals are labeled separately and are not billed twice. Missing usage stays unknown; the interface distinguishes a complete cost estimate from a known priced subtotal.

For earlier compaction, set `compactionRatio` in `/settings`: `0` disables it; `0.8` is a starting point when enabled. Context length can affect information use, so earlier summaries may improve focus, but can lose detail and add requests. The context reserve may trigger sooner. `/compact` gives you manual control.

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

### Sign in to MCP servers with OAuth

Remote MCP servers that use OAuth need no credentials in the config; declare only the address, for example `"mcp": { "servers": { "docs": { "url": "https://mcp.example.com/mcp" } } }`. When such a server rejects a request, the error names the command to run: `/mcp login docs` in the TUI or `clarook mcp login docs` in a shell. Clarook prints the authorization page address, tries to open it, and waits for approval on `http://127.0.0.1:<port>/callback`. If the browser runs on another machine, hand back the address it ends on: paste it into the terminal with `clarook mcp login`, or run `/mcp login docs ADDRESS` in the TUI. `/mcp logout docs` or `clarook mcp logout docs` deletes the stored credentials. After a successful `/mcp login`, a server that had failed for missing credentials is connected right away and its tools appear without `/reload`; other servers and extensions are left untouched. While a run is active the connection is left as is. A server that is already connected keeps its connection and uses the new credentials on its next request. A server waiting for sign-in also reconnects by itself at the start of the next run once `clarook mcp login NAME` has completed in another terminal.

Clarook finds the authorization server from the MCP server's protected resource metadata, registers itself as a public client when the authorization server allows registration, and uses the authorization code flow with PKCE. Access tokens are refreshed shortly before they expire and once when the server rejects one; if that fails, or the server asks for additional permission, the tools report that sign-in is required. Tokens are stored in `~/.clarook/mcp-auth.json`, readable only by you, keyed by server name and address, and are not written to session logs. OAuth is not used for a server whose config sets an `Authorization` header.

Optional `oauth` fields on the server entry: `clientId` and `clientSecret` for a client you registered yourself (`clientSecret` may use `${ENV_VAR}`), `clientName` to register under another name than `clarook`, `callbackPort` for a fixed redirect port, `scope` when the server does not advertise one, and `authServerMetadataUrl` to name the authorization server's metadata document when discovery finds the wrong one. Authorization and token endpoints must use HTTPS unless they are on the local machine.

### Use a WebSocket connection for Responses

Providers with `"protocol": "openai-responses"` send each request over a new HTTP connection by default. Set `transport` on the provider to keep one WebSocket connection open instead:

- `websocket` reuses the connection and still sends the full history each time.
- `websocket-cached` also continues from the previous response on that connection, so a request carries only the new input items. Clarook does this only when the history is exactly the previous request plus the previous answer; after you edit, drop or compact context it sends the full history again. If the server no longer has the previous response, the request is repeated once with the full history.
- `auto` behaves like `websocket-cached` and switches to HTTP streaming for the rest of the session if the connection cannot be opened or fails before the first event.

A connection is replaced after 55 minutes and closed after 5 idle minutes. `websocketConnectTimeoutMs` (default 15000) limits the handshake. Streaming, usage, request rewriting by extensions and wire recording work the same on both transports. The connection address is the provider's `baseUrl` with the `ws` scheme plus `/responses`; this has been verified against a local test server only, so the default stays `sse`.

### Keep the prompt cache warm

Provider prompt caches expire after a few minutes. When a tool call runs longer than that, or you pause to read, the next request pays full input price again. With `cacheWarming` on, Clarook repeats the last request with a one-token output limit shortly before the cache entry expires, so the entry stays alive.

Each refresh is a paid request, so this is off by default and bounded:

- Set `cacheWarming` to `streaming` to refresh only while a run is active, or `idle` to also refresh between your messages. `/settings cacheWarming` changes it for the current session right away.
- A model is eligible only when its config entry declares a lifetime for the active retention tier with `promptCache`, in seconds, for example `{ "name": "claude-sonnet-5", "promptCache": { "short": 300, "long": 3600 } }`. Use the conservative end of any published range. `cacheRetention` chooses the tier: `short` (default) uses the provider's default lifetime; `long` asks for extended retention, so Anthropic cache breakpoints carry `ttl: "1h"` and OpenAI Responses and Chat Completions requests carry `prompt_cache_retention: "24h"`. Anthropic bills one-hour cache writes at twice the input price and the session cost counts them at that rate. `cacheTtlSeconds` was replaced by `promptCache` and is rejected at startup. `cacheRetention` takes effect at the next start.
- Before every refresh Clarook estimates the saving from the model's prices and the last prompt size, and sends it only when the expected saving is at least $0.05. While a run is active the next request is certain; when idle Clarook assumes a 15% chance that you continue in time.
- Refreshing stops one hour after the real request while running, 30 minutes after it when idle, when the timer fires too late to be a cache hit, and as soon as you edit or compact the context, switch routes or change model. A new request starts the count again.
- Requests routed by a virtual model, requests using a provider-side context window, and Anthropic requests with budget-based thinking are not refreshed, because repeating them would not hit the same cache entry.

A refresh adds a `cache warmed` line with its cost to the transcript and counts toward the session totals; it never enters the model's context. `/context` shows the next decision and the reason when nothing is scheduled. Extensions can override each decision with `onCacheWarmingDecision({ warmCost, missCost, continuationProbability, action })` by returning `{ action: "warm" }` or `{ action: "stop" }`; `stop` holds until the next real request.

### Choose a theme

Set `theme` in `/settings` or in your config. Two themes are built in: `eagle` (the default), feather gold with sky-blue notices, and `raven`, a deep feather purple with steel-blue notices. While Clarook works, the mark and the sweep on the status line pass through the colors a feather shows as it turns in the light: indigo, steel blue, peacock green and plum for the raven, amber and straw for the eagle. They share one structure and differ only in those two hues; errors are red and success is green in both. Each theme has a set for dark terminals and a set for light ones. At startup Clarook asks the terminal for its background color, picks the matching set, and raises the contrast of any color that would be too faint on that background by changing its lightness only. A terminal that does not answer within 100 ms is judged by its `COLORFGBG` value, and treated as dark when that is missing too. The change applies at the next start, or right away with `/reload`, which redraws the transcript in the new colors. The set also switches when the terminal reports a light/dark change while Clarook runs (DEC mode 2031; terminals without it keep the set chosen at startup), and text already on screen is recolored in place. A third built-in theme, `system`, draws with the terminal's own 16 colors instead: magenta accents, red errors, yellow notices, green success, faint secondary text and default-foreground body text; nothing is contrast-adjusted and marks do not animate between shades. `clarook themes` lists every theme with its source (built-in, user, project, package) and marks same-named themes that are shadowed. Built-in names win over files; among files the order is user, trusted project, packages. HTML exports of `system` use a fixed stand-in color table.

For your own colors, save `~/.clarook/themes/NAME.json` and set `theme` to `NAME`. Start from a built-in palette and override the roles you want with six-digit hex values:

```json
{ "base": "raven", "colors": { "accent": "#8fb4ff", "brand": "#8fb4ff" } }
```

Roles are named by purpose: `text`, `muted` and `subtle` for three levels of text; `accent` for the interface's own marks (the seal, call and prompt marks, the cursor) and `accentDim` for the seal at the bottom of a breath; `brand` for the product name; `danger` for errors and anything that needs you; `notice` for notices and changes; `success` for added lines. Every role is a foreground color: Clarook paints no backgrounds, so the interface sits on whatever your terminal shows. The built-in themes also leave body text in your terminal's own foreground color; a custom theme that sets `text` colors it explicitly. `base` is `eagle` or `raven`; roles you leave out come from its set for your terminal. An unknown role, a malformed color or an unknown theme name is an error at startup.

`clarook themes` lists the themes. `clarook themes show [NAME]` prints a specimen screen in your terminal with every role and its use, and `clarook themes --html FILE` writes the specimens for dark and light terminals as a web page, which is the quickest way to judge a palette you are editing.

### Choose how much motion you see

While Clarook works, the mark in the header breathes and a light sweeps across the working label, slowly while waiting for the model, faster while the reply arrives, and tinted while tools run. A changed label reveals only the part that changed, the newest characters of a streaming reply appear faint and dry within half a second, and the mark returns to full brightness when the work ends. The `animation` setting chooses how much of this you get: `smooth` (default) redraws the mark and the status line about fifteen times a second, `steady` steps twice a second with none of the other effects, and `off` keeps everything still while the elapsed time still updates. Choose `steady` or `off` over a slow connection or when motion distracts you. The setting applies from the next start.

### Choose how the screen is redrawn

Clarook writes only the character cells that changed between two frames. A line that contains characters whose width terminals disagree on, such as emoji with a skin tone, is rewritten in full. If text still appears shifted or leaves stray characters, set `redraw` to `rows`: every changed line is rewritten in full, at the cost of more output.

### Draw Mermaid diagrams

A Mermaid code block in a reply is drawn as a diagram made of box-drawing characters. The `mermaid` setting chooses when: `streaming` (default) draws while the reply arrives, `final` draws once it is complete, `off` leaves the code block as written. A diagram wider than the text column, or one the renderer cannot lay out, stays a code block. The setting applies from the next start.

### Show images in the terminal

In terminals with the Kitty graphics protocol or the iTerm2 inline image protocol, images from tool results and from your own messages are drawn in the transcript below their text summary. `inlineImages` chooses the protocol: `auto` (the default) follows what the terminal reports, `kitty` or `iterm2` forces one when a multiplexer hides it, and `off` keeps the text summary only. `imageWidthCells` (default 60) limits the width in terminal columns. Both apply at the next start. Terminals without either protocol show the same text as before. Sub-session views and the inspector show images as text. In terminals with the Kitty graphics protocol, images also appear in the request inspector (event, message and result views) and in the `/tasks` log view, under their text description. They are cropped while scrolling and removed when the viewer closes. iTerm2 keeps the text description in these two viewers. Images produced inside a sub-agent are drawn in the expanded sub-agent block; folded and tail views keep the one-line description.

### Rebind keys

Application keys are named actions. `/help keys` lists every action with its current keys. To change one, add a `keybindings` map to your config: Keys inside the inspector, the context workbench, the task panel, the session picker, settings and other dialogs are named actions too (`app.inspector.*`, `app.tasks.*`, `app.session.*`, `app.settings.search`, `app.list.*`, `app.view.*`); list navigation follows `tui.select.*`. An action that only works inside one screen may share a key with a main-screen action, but not with quit, save, palette, inspector or context. `/help keys` lists every action with its current keys.

```json
{ "keybindings": { "app.inspector": "ctrl+y", "app.clipboard.pasteImage": ["alt+v"], "app.images": [] } }
```

A value replaces the default for that action. A list binds several keys and an empty list disables the action. Write keys as `modifier+key` with `ctrl`, `shift`, `alt` or `super`, for example `ctrl+shift+x`, `alt+enter`, `shift+pageUp` or `f5`. The editor's own `tui.*` actions, such as `tui.editor.undo` or `tui.input.newLine`, use the same map. Hints on screen follow your bindings; setting notes and `--help` text name the default keys.

Clarook checks the map at startup and exits with a message when an action id is unknown, a key is malformed, two application actions share a key, or `app.quit` or `app.interrupt` has no key. Changes apply at the next start, or right away with `/reload`; if the map is invalid on reload, the current keys stay and a note says why. Keys inside menus, the inspector and the context workbench are fixed.

### Run local models with a llama.cpp router

Clarook can manage a [llama.cpp](https://github.com/ggml-org/llama.cpp) server running in router mode, that is, started without a model so it loads and unloads GGUF models on demand.

```bash
clarook llama connect                 # default http://127.0.0.1:8080; or pass the URL
clarook llama list
clarook llama load MODEL              # add --unload-others to free memory first
clarook llama unload MODEL
clarook llama search qwen             # GGUF repositories on Hugging Face
clarook llama quants OWNER/REPO
clarook llama download OWNER/REPO:Q4_K_M
```

`connect` adds a provider named `llama.cpp` with `"router": "llama.cpp"` to your config. Inside the TUI, `/llama` shows the router's current models: pick an unloaded model to load it, a loaded one to unload it, or **Download model…** to search Hugging Face. While a load or download runs, Enter or Esc asks whether to stop it. When other models are loaded, Clarook asks whether to unload them first; it never unloads silently and never deletes model files.

Loaded and sleeping models appear in `/model` as `llama.cpp/NAME`. With router autoload on, unloaded models appear too and load on first use. The list is rebuilt from the router's state at session start, on `/reload` and after each `/llama` action. Every chat model is also offered to scripts as a classifier; decision models, which the router reports with `decisions` output, are offered only as classifiers and answer through `/v1/systemone`. To use that endpoint on another server, list the names under `decisionModels` on the provider.

The server performs downloads itself, so for gated repositories it needs `HF_TOKEN` in its own environment. Search reads `HF_TOKEN` or the Hugging Face token file when present. Set `LLAMA_API_KEY` when the server was started with `--api-key`.

### Use PowerShell on Windows

On native Windows the built-in `bash` tool runs Git Bash. Set `"powershell": true` under `defaults` to also offer a `powershell` tool, for tasks that depend on PowerShell modules or Windows-native commands. Add `"tools": { "disable": ["bash"] }` to leave the model only PowerShell. Your own `!command` lines keep using Bash.

Clarook looks for `pwsh.exe` on `PATH`, then `%ProgramFiles%\PowerShell\7\pwsh.exe`, then `powershell.exe` on `PATH`, then Windows PowerShell under `%SystemRoot%`. Set `CLAROOK_POWERSHELL` to use another executable. Each call starts a new process with `-NoProfile -NonInteractive -ExecutionPolicy Bypass` and UTF-8 output; an execution policy enforced by an administrator still applies. The setting is ignored on other systems and takes effect at the next start.

### Replace or extend the system prompt with a file

Save `~/.clarook/SYSTEM.md` to replace the built-in system prompt, or `~/.clarook/APPEND_SYSTEM.md` to add to it. A project can carry its own `.clarook/SYSTEM.md` and `.clarook/APPEND_SYSTEM.md`. The project files are used only after you trust the project directory in the TUI, in the same review that covers project extensions and packages. A trusted project file takes the place of your file of the same name; the two are not combined. `--system-prompt` and `--append-system-prompt`, or the matching defaults in your config, take precedence over both. With `--extension-discovery user` or `off`, an untrusted project's files are skipped without a prompt. When a trusted project's file replaces the file of the same name in `~/.clarook`, `/resources` lists which file is used and which is skipped.

A project can also carry `.clarook/settings.json`, an object shaped like `defaults` in your config, and a `.clarook/themes/` directory. Both come under the same directory review. Once the directory is trusted, the project's settings override your `defaults`; a preset and command-line flags still win. Project themes can be selected by name, after your own themes of the same name. The `/settings` screen names `project settings` as the source of a value that comes from this file. The project layer applies to the directory Clarook was started in.

### Install packages

A package bundles extensions, skills and prompt templates so they can be installed, updated and removed as one unit.

```bash
clarook packages install npm:@example/tools@1.0.0
clarook packages install git:github.com/example/tools@v1
clarook packages install ./local-package
clarook packages list
clarook packages update
clarook packages remove npm:@example/tools
```

Installed packages are declared in `packages` in your config and load at the next session start. A package is an ordinary directory or npm package. Without a manifest, Clarook loads `extensions/` (code files and `name/index.*`), `skills/` and `prompts/`. To choose other paths, add a `clarook` key to `package.json`; entries are relative to the package root and accept `*`, `**`, `?` and `!exclusions`:

```json
{ "name": "my-tools", "clarook": { "extensions": ["./src/extension.mjs"], "prompts": ["./docs/prompts/*.md"] } }
```

To load only part of a package, use the object form in config. Omit a type to load all of it, use `[]` for none, patterns to keep matches, `!pattern` to exclude, and `+path` or `-path` for one exact path. Filters only narrow what the package declares.

```json
{ "packages": [{ "source": "npm:@example/tools", "skills": [], "prompts": ["prompts/review.md"] }] }
```

A package is identified by its npm name, its git address without the ref, or its absolute local path, so the same package is not loaded twice. Exact npm versions and git tags or commits are pinned: `update` leaves them alone and moves only branches and version ranges. Local packages are used in place, not copied.

Packages can run extension code; review one before installing it. npm installs run with `--ignore-scripts`, so package code runs only when loaded as an extension. Clarook never downloads at startup: a declared package that is not installed is skipped with a message naming the install command.

To share packages with everyone working in a project, add `--local` (`-l`): `clarook packages install --local SOURCE` writes the declaration to `./.clarook/packages.json`, and local paths are stored relative to the project. Project packages load only after you trust the project directory in the TUI, in the same review that covers `.clarook/extensions`; headless runs refuse an untrusted project. When your config and the project declare the same package, the project entry is used. `clarook packages update` leaves project packages alone until the directory is trusted. Removing one declaration keeps the installed files while the other still declares the package. A package can also carry themes: JSON palettes in its `themes/` directory, or listed under `clarook.themes` in its `package.json`, can be selected by name like your own. A theme of the same name in `~/.clarook/themes` wins. Themes from project-declared packages are not offered, because the theme is chosen before the project is reviewed.

To try a package without declaring it, pass its source to `--extension`: `clarook --extension npm:NAME` or `clarook --extension git:HOST/OWNER/REPO@REF`. The package is kept under `~/.clarook/tmp` and nothing is written to your config. It is checked against its source on every start and on `/reload`; an exact npm version or a git commit already checked out is left alone. With `--offline`, or when the check fails, the cached copy is used. A package tried this way takes precedence over a declared package of the same identity.

After `clarook packages update` moves a package to a higher `version`, the sections of its `CHANGELOG.md` between the old and new version are printed. Headings look like `## [1.2.0]` or `## 1.2.0 - 2026-01-01`. Set `clarook.changelogPath` in the package's `package.json` to read another file, or to `""` to print nothing.

### Work and resume

Built-in tools read, write and edit files, run commands and fetch pages: `read`, `write`, `edit`, `bash` and `fetch`. The model searches through `bash`. Three more tools are off by default and turned on in `/settings`: `searchTools` adds `grep` and `glob` (bundled ripgrep, useful where `rg` is not installed or `bash` is disabled), and `plan` adds a visible checklist. The agent continues through tool calls until the model finishes. In fullscreen mode, PgUp/PgDn pages through the transcript; Shift+PgUp/PgDn selects a request, and Enter folds or expands it when the input is empty. Esc closes a view or returns to live output before interrupting a running turn. `/session` creates, resumes, navigates and copies sessions. Type in the resume list to search all saved sessions by their original user/assistant text, display name, model, directory or path. History, API bodies and original tool output are stored locally.

Slash completion, `/help`, and Ctrl+K show the same callable names. Built-in commands take priority over templates, and templates take priority over skills with the same name. Skills hidden by a command remain available to inspect and load by path.

Use `/resources` to review the prepared skills, prompt templates, extensions, providers and MCP server sources, slash-command winners and captured discovery diagnostics. Saved system-instruction sources appear separately, following the current route and context edits; a source label does not verify the file's current contents. Missing source evidence is shown as unknown. The scrollable view uses existing preparation results without scanning files, loading modules, connecting servers or calling the model. It preserves the draft and session history. In history-only views it still shows saved instructions and marks runtime resources as not prepared.

Discovery diagnostics retain their source paths. Duplicate-skill and duplicate-template diagnostics show the selected and skipped files directly. Project templates keep precedence over personal templates; an invalid project template does not hide a valid personal one. Diagnostics belong to the same preparation result as the available skills and templates.

Prompt-template descriptions use YAML frontmatter, including quoted and multiline text and UTF-8 BOM files. The header stays out of the expanded message; body line endings and parameter substitution are preserved. Invalid YAML or an unclosed header produces a diagnostic and skips that template while other templates remain available.

Use `/session name` to edit the display name, or `/session name Checkout refactor` to set it directly. Apply an empty name in the editor to clear it. Names appear in the header, session list and resume search. They are shared across the session tree, survive restart and stay out of model input. Renaming leaves the file path unchanged. Copies inherit the current name, including extraction from an older position, and can then be renamed independently. The text editor applies changes when idle; the inline command can rename during a turn.

For scripts, `clarook sessions name FILE` shows the name, `clarook sessions name FILE "Checkout refactor"` sets it, and `clarook sessions name FILE ""` clears it.

Resume search includes all original user and assistant text in each saved session, including earlier routes and originals later edited, excluded or compacted. It searches recorded history, not the current effective context: replacement text, reasoning, tools, shell output, images and summaries are outside this search. Separate words must all match, and can match different fields; use `"cache TTL"` for a consecutive phrase, with case and whitespace ignored. An unfinished quote is searched literally. Relevance ranks each word by name match, other literal match, then fuzzy name/directory match; Recent and Created keep their time ordering. Use `re:build.*failed` for a case-insensitive JavaScript regular expression. It matches names, file and model identifiers, directories, and individual original messages with their original whitespace. An invalid expression shows its error and lets you keep editing. Matching runs synchronously, so an expensive expression can delay input.

The resume list starts with recent conversation activity. Ctrl+W switches between all folders and the current session directory, Ctrl+N shows only named sessions, and Ctrl+O cycles Recent, Created, Relevance and Threaded. Threaded groups copies under the recorded parent file and orders branches by their latest activity. Typing a query shows a flat list of matches. Search text stays in place; these controls affect only the open list. Sessions with unknown directories remain available under All folders. All folders covers the configured session directory, without scanning unrelated projects. `--resume` and `/session resume` accept an explicit path, an exact filename or a unique filename prefix. Ambiguous prefixes list candidates and open nothing. New sessions and independent route or tree copies each receive a UUID. Copies record the absolute path of their immediate source file. Renaming a display name preserves that relationship. Moving or deleting the parent file leaves the recorded path in the copy. A copy whose parent is outside the visible tree remains selectable. Older logs can be browsed, resumed and copied.

In the resume list, Ctrl+D opens a permanent-delete confirmation that defaults to Keep session. Delete only the selected log and its trace, MCP, recording and input sidecars; independent tasks and project files stay. Sessions held by this app or another writer cannot be deleted. Cancelling keeps the search and draft; deleting stays in the list without switching sessions. There is no trash or undo.

In `/session tree`, select a history position and choose **Edit label**. Apply an empty value to clear it. Labels are shared across routes and participate in tree search; they do not enter model input or make an incomplete tool exchange resumable. Route copies inherit current labels only for retained nodes, with references adjusted to the copy. Whole-tree copies retain every label fact. Copies can then change labels independently.

`/session extract` saves the current route to an independent file; `/session duplicate` copies the whole tree, including other routes and the saved selection. Neither operation switches the current session or sends a request. Ctrl+E and the tree's position menu also offer **Extract route here**. Copies preserve referenced recordings and known request usage; they do not copy workspaces or child-task files. A route containing a custom request without sufficient input provenance can refuse extraction; use whole-tree duplication to preserve it.

For scripts, use `clarook sessions extract FILE [POSITION] [--dir D]` or `clarook sessions duplicate FILE [--dir D]`. POSITION is a zero-based original event number shown in details, and means after that event. Omitting it extracts the full current route, including late usage and recording facts. Outputs default to the source file's directory. The source remains unchanged; resume the printed new file explicitly. `/session select POSITION` and `/session stop-and-switch POSITION` expose the corresponding navigation actions. The old fork commands are removed.

Use `/session export [FILE.html]` or `clarook sessions export FILE [OUTPUT.html]` to create a local, self-contained HTML viewer of the full recorded tree. The TUI prompts for the destination when omitted; the CLI defaults to a `.html` file beside the source. Memory-only sessions can also export. Existing files are never overwritten and parent directories must already exist. Export works without a provider key and snapshots the committed prefix without stopping active work. The page opens on the saved route and can browse other branches, labels, original messages, context revisions and ordered text/images. Execution details and final model results remain distinct; error and unknown states stay visible. Other saved metadata and raw events expand on demand. User and assistant messages and summaries render Markdown, including lists, tables and fenced code. Fenced code with a language that highlight.js knows is colored by the copy of highlight.js embedded in the page. Tool output, embedded HTML and external image references stay literal. The page fetches no resources and nothing is uploaded. It can contain saved instructions, file contents and command output; it is a viewing copy, not a restorable backup or a reconstruction of provider requests. Recorded body attachments are not loaded. When you export from the TUI, tools with an extension renderer also show the renderer's output for the call and for the result under the recorded content: its terminal lines at 100 columns, with colors, kept as text. The CLI and RPC exports do not run renderers. Use `duplicate` for a portable JSONL session with its recorded bodies. All three ways, including the RPC `export_html` command, carry extension tool views (custom call and result displays). The command-line export loads user-level, configured and package extensions for the session's directory; project extensions are loaded only when the project is already trusted, otherwise the export proceeds without them and says so on stderr. Exported pages take their colours from the theme: the TUI uses the palette on screen, the command line and RPC use the configured theme's dark set.

`/session share` uploads the same viewer as a secret GitHub gist through the `gh` command you are logged in to, and prints the gist URL. It asks before every upload, because the file holds prompts, replies, tool arguments, command output and file contents, and anyone with the link can read it. Download the HTML file from the gist to view it. Clarook has no hosted viewer. Before anything leaves the machine it shows what will be uploaded: the destination and visibility, the generated file with its size, counts of messages, tool results, images and branches, and the path of the page so you can open it first. Declining uploads nothing.

Built-in `edit` accepts `path` and a nonempty `edits` array. Each item has `oldText`, `newText` and optional `replaceAll`. Every item searches the same original file; matching, ambiguity or overlap errors leave the whole group unwritten. Each item requires a unique match unless it explicitly sets `replaceAll: true`. Valid changes are written together after all checks. The former top-level `oldText`/`newText`/`replaceAll` input is rejected. Tool previews show each requested replacement and its range; historical parameters remain readable.

The `userMessagesOnly` child scope inherits prior user messages with current edits and exclusions applied, including early requirements covered by compaction. Tool results and assistant steps are omitted. Those early messages can increase child input size.

Each built-in `bash` call starts in its configured working directory. `cd` affects only that call; use `cd path && command` to run elsewhere. Shell directory changes do not carry over to later calls. While `bash` or `powershell` runs, the TUI shows the last five lines of its output under the call, refreshed at most every 100 ms, until the result arrives.

Session files are kept outside your project, in `~/.clarook/sessions/<project>/` with one folder per working directory, so the journal and the recorded API exchanges never appear in the working tree or in the model's view of it. Set `sessionsDir` in the config (a relative path is relative to the working directory) or `CLAROOK_SESSIONS` to keep them elsewhere. Sessions remember their directory. Resuming from another directory keeps the saved root for tools, attachments, completion and project resources. Use `/session directory` to choose a new root, or `/session directory /path` to provide it directly. Older sessions without a recorded root and sessions whose directory has moved use the same chooser; the confirmed directory is saved in the original history. For noninteractive use, run `clarook sessions directory SESSION_FILE DIRECTORY` before resuming.

Directory changes preserve saved instructions and manual system-prompt edits. They do not reload the new directory's `AGENTS.md` or rewrite old paths. Choosing the existing current/defaults setup source rebuilds its prompt and work configuration. The current execution directory is recorded separately, remains visible after compaction, and can be changed through the session operation rather than a context edit. Historical requests keep their original directory facts.

Use `@path` to attach a UTF-8 text file, or `@"path with spaces.txt"` for a path containing spaces. Type `@` to choose a file path; completion reads names only, and contents are attached when you submit. Multiple references, such as `Compare @a.txt @b.txt`, attach both files. Files over 50 KiB, binary files and invalid UTF-8 are skipped with a notice. Ctrl+V pastes text or an image from the clipboard on Windows and Linux; Alt+I lists attached images and lets you remove one.

Attachments come from your original input, independently of prompt-template substitution. For an installed `/review` template, `/review @a.txt @b.txt` attaches both files even if the template only uses `$1`. Templates and skills generate message text: their own `@path`, a constructed `@$1`, or a leading `!` stays text and does not automatically attach files or run a user shell command. Later model tool calls follow the session's approval rules.

A text-only response that reaches its output or context limit is kept as incomplete and stops without automatic continuation. Tool calls in a truncated response are not executed.

Tool approval checks the argument values that execution will use, after any local validation and supported scalar conversion. Arguments rejected by local validation return a tool error without prompting for approval; the original model arguments remain in history. OpenAI-compatible streams finish at `[DONE]` without waiting for the HTTP connection to close, preserving preceding usage information. The adapter still requires a valid completion reason before executing tool calls.

Path approval rules match the resolved target using normalized project-relative or absolute patterns with `/` separators. For example, `src/../private.txt` is checked as `private.txt`, while `..cache/file.txt` remains inside the project. Use `edit:src/**` rather than patterns containing `./` or unresolved parent segments; raw input spelling does not grant additional access or cause an extra denial.

While a model generates tool calls, the TUI shows each tool's name and received argument bytes. Retry, cancellation and failure clear unfinished tool previews. Execution uses the complete response after validation and approval. Provider and Agent integrations receive text, reasoning, tool argument updates and attempt lifecycle through the single `onStream` callback; the former `onDelta` and `onReasoning` callbacks have been removed. Partial updates are temporary display data, not saved conversation facts.

Extensions can record side events without changing which request owns its captured input and HTTP bodies. Main and child live transcripts follow the committed event order, including events appended by synchronous observers. Main-session replay uses the same sequence.

Extensions can supply `slots.beforeToolCall` to return `{ args: replacement }` before approval; returning nothing preserves the prepared arguments. Replacement values go through the existing JSON argument validation and scalar conversion. Invalid replacements and preparation errors return a tool error without execution. Approval reads a fixed final snapshot, and execution receives a private copy. The original model call remains unchanged in history and future model inputs.

Each call that reaches approval records its final parameters as a `tool/arguments` event, tied to the original assistant event and call ID. Inspect **Model arguments** and **Prepared arguments** side by side, including denied calls and sessions reopened without body attachments. Preparation does not prove approval or execution. Recording start events reference the parameter fact instead of duplicating it. The hook uses existing slot replacement rules; factory-created children receive their own hook instance, while static SDK tool arrays keep inherited slots.

When an executor returns or throws, `tool/executed` records its result immediately, including SDK sessions without Recording. It replaces the former recording completion event. Inspect **Execution result** separately from **Original output** bytes and **Result for model**. The final `tool/result` references its execution event and is the only result projected into model input. Calls rejected before execution have no execution fact. A saved execution result without a final model result remains unresolved; restoring it does not replay the tool or substitute its original result. In-memory SDK users must persist their event log to recover it after exit.

Tool `execute` returns a `ToolResult` object with ordered `content` text/image blocks, optional runtime `structuredContent`, optional execution `details`, and optional `isError`. Text tools use `textResult(text)` from `src/tool-result.ts`; the old string return contract is removed. `read` returns PNG, JPEG, GIF and WebP bytes directly as an image block, within the existing 20 MiB whole-file budget; line ranges apply only to text. Original execution and final model content can each contain inline image bytes. Execution `details` are saved for inspection; `structuredContent` is not separately saved in native events. Raw recording keeps its existing capture policy.

Extensions can supply `slots.afterToolCall` to return `{ content?, structuredContent?, isError? }` for a known execution result. Returning nothing keeps it unchanged. The hook observes the immutable model call, approved arguments and executor result; the hook can replace the entire ordered model content, including images, its paired program JSON and its error flag. Replacing content without new `structuredContent` discards the old program value. Execution duration, outcome and history references stay fixed. Unknown outcomes and calls that never executed skip the hook. Post-processing errors become explicit error results while preserving the executor's original status. Cancellation ends the local wait, records an interrupted post-processing response and discards late patches; extension code must cooperate with its signal to stop. Tool hooks use the same child-instance ownership rules, and post-processing runs in call order before existing result annotations.

The `task` tool delegates work to a child context. Follow up by passing the exact ID from its result as `resume`. New children use `sub-` plus a full UUID, so copying parent history cannot reassign an earlier child's handle to a new task. The terminal shows short `sub #N` labels; these are display numbers, not resume IDs. Existing `sub-N` handles still refer only to their original child logs. Copying parent history does not copy child logs.

In the TUI, use Ctrl+O to fully expand a child card and inspect its own recorded scope name, original model and tools, steps per run and remaining delegation depth. Built-in scope descriptions are references; custom scopes can reuse those names. `No numeric limit` does not override a custom termination policy. Missing or invalid identity is shown as unavailable and does not enable resume. Ctrl+R inspects the child’s actual requests and context in read-only mode.

Tasks run in the foreground unless the model explicitly sets `background: true`. Background tasks keep their own contexts while the main conversation continues. Open `/tasks` to see their actual state, inspect results and logs, stop one run or stop the current session's foreground work and task tree. The main input can be ready while background work is still running. Execution completion and delivery of a report to the main conversation are shown separately; starting a task is not completion.

The start acknowledgement contains a run ID. The model queries `task({ action: "status", run: "exact-run-id" })`, uses action `"wait"` to import the final result, or `"cancel"` to stop that particular run. Follow-ups still use the child ID in `resume` and create a new run. Cancelling a wait leaves the child running. Results imported through `wait` use its ordinary tool response and are not automatically posted a second time.

Esc interrupts the foreground activity or its wait, leaving background tasks running. Background tasks share the project directory and their original tool permissions; assigning separate files is a coordination rule, not file isolation. Switching sessions keeps accepted background work alive in this process and preserves its original approval rules. If A has a background task when you switch to B, A keeps its own journal. Closing Clarook stops its task trees, saves each journal and releases its write lock. Restarting restores recorded results or an unknown interrupted state, without automatically rerunning work.

By default, a background report can trigger a reply when its parent is naturally idle. Set `subagents.completion` to `notify` to wait for your next explicit action instead. Neither mode overrides a stop, step limit, inactive session or unrelated history route. Reports are marked as automated sub-agent output and do not grant user authorization. Noninteractive runs wait for background work and permitted continuation before producing their single final result.

The child keeps its original type, selected provider/model, actual tool names, per-run step limit and remaining delegation depth, including after restarting Clarook. Raising the current depth does not expand its delegation rights; reducing it below the original requirement rejects the follow-up. Missing original resources or an explicit type change also reject it before model execution. Older child logs without an execution identity remain readable but cannot be resumed. Approval follows the parent's current rules; model aliases and tool implementations are not version-pinned.

Nested tasks keep their live logs across tool and runtime preparation. Saving status, Ctrl+S, session switching and shutdown include the whole task tree. Failed writes remain available for retry under the existing exit rules. Core integrations use `new TaskSessions(log).tool(options)`; keep that owner across runs and use `logs()` for final saving and release. Both task tools and `inProcessRunner` take a complete `model` prepared with `prepareModel({ provider, modelLocator, contextWindow, price?, effortLevels? }, compaction?)` from `dist/src/model.js`. Task tools accept a model getter for current-session choices; `modelFor(locator)` must return the same complete shape for explicit child models and restoration. Each dispatch gets an independent compaction configuration bound to its actual model window. Automatic preservation reads that window when compaction runs, including after model changes and in nested tasks. `inProcessRunner` also requires a prepared `log`.

For background completion in core integrations, pass the same owner as `tasks` to `new Agent({ log, provider, tools, tasks, onContinuationError })`. Configure it with `tasks.configure({ completion, maxConcurrent })`; subscribe to `runs()` snapshots for display. Shutdown calls `stopAll()`, awaits `waitForIdle()`, then saves and releases `logs()` and tool resources.

New child histories are captured per event and installed once, avoiding intermediate array copies during initialization. Core integrations can use `EventLog.create(events, { filePath, sourceRecording })` for the same behavior. It rejects invalid JSON before acquiring a writer, requires unused target journal and recording paths, and copies referenced bodies before writing history. Live `append` keeps the existing immutable snapshot rules.

Open these entries in `/settings`, switch to **Saved defaults**, and restart to use the new values. They also work in named presets and command-line flags:

| Setting under `defaults` | Default | Meaning |
| --- | --- | --- |
| `maxSteps` | unset / `null` | Main model steps per turn; no limit by default. `--max-steps N\|none` |
| `subagents.maxSteps` | `null` / `inherit` | Steps per child run. A type's limit wins, then this setting, then the parent's limit. `--subagent-max-steps N\|inherit` |
| `subagents.depth` | `1` | Child generations from main. `1`: children cannot delegate; `2`: grandchildren allowed. `--subagent-depth N` |
| `subagents.maxConcurrent` | `20` | Active child runs across the session tree, including preparation, cleanup and resumed runs. Full capacity rejects new work. `--subagent-max-concurrent N` |
| `subagents.completion` | `continue` | Automatically process completed background reports, or `notify` to wait for your next action. `--subagent-completion continue\|notify` |

The two background settings also apply immediately through **Current session** in `/settings`. Lowering concurrency leaves existing work running and limits new dispatches.

One model response and its tool batch count as one step, even when the batch contains several calls. Compaction requests and transport retries are outside this count. A low cap can stop unfinished work; it does not tune reasoning effort, output tokens or concurrency. These numeric settings accept positive integers; `none` removes the main cap, while child `inherit` uses the parent cap, including no limit. Saved changes preserve the first constraints of existing children. Move old top-level `subagents.maxSteps` and `subagents.depth` into `defaults.subagents`; old locations now fail at startup.

### Run your own commands

Type `!git status` and press Enter to run it and include the command and result in the next model context. Use `!!git status` to display and save both without adding them to context. `/shell` prepares the same input. Neither scope sends an API request.

The footer shows **Shell** and the selected context scope. Shift+Tab switches scope; idle Esc keeps the text and returns to chat. Typed and pasted prefixes work alike, including fullwidth `！` and `！！`.

Commands run while idle, from the project directory, with a 120-second timeout. Each command starts fresh; `cd` applies only to that command. Busy commands stay in the input. Images stay attached for chat, and `@path` is passed literally to the shell. Interactive programs requiring terminal input are not supported. Long output is saved in full with a readable path and a bounded preview.

Esc or a timeout requests cancellation, then ends local waiting without waiting for inherited output pipes. Captured output is kept; later output is no longer collected. The result is marked unknown because descendant termination and external effects are unverified. Windows uses `taskkill`. Normally completed commands still collect output until the streams close.

Providers support OpenAI Chat Completions, OpenAI Responses and Anthropic Messages. See the [relay configuration example](examples/config.relay.json) for compatible endpoints.

The `assemble` hook builds readable system/tail messages once per preparation boundary, including an enabled post-turn check. It can run again after a compaction wait, so keep it free of execution side effects. Native windows are carried separately.

Provider integrations pass a `PreparedInput` object: `provider.complete({ messages }, tools, options)`. Custom providers receive this object in `complete`, `wire` and `wireMap`; read its `messages` field. The former message-array signature has been removed. HTTP request bodies and recorded JSON for ordinary messages remain unchanged.

The Responses adapter exposes optional `provider.compact(input, options)` and `compactWire(input)` for the standalone native endpoint. Pass the returned `window` as `input.native` on the next call, with only current system instructions and new messages in `input.messages`. The entire returned window is replayed, including retained items and unknown fields; it is bound to the provider configuration, endpoint fingerprint and exact model. Current system instructions are not sent to compact; they are sent as instructions on the next ordinary request. Native requests omit ordinary generation settings and textual summary templates. An invalid successful response retains known usage on `ProviderError.usage`. Session compaction uses this transport through the same prepared input and event log; there is no automatic cross-strategy fallback or history reconstruction. Context budget helpers now live in `src/context.ts`; `contextSize().tokens` and `contextTokens()` return `null` while a native total is unknown. Custom providers must carry `input.native` or explicitly reject it, rather than sending only the readable messages.

## Drive Clarook over stdio

Run `clarook rpc` to control one session from an IDE or another process. Write one UTF-8 JSON object per line to stdin and read stdout continuously. Supply a string `id` to match a command with its response. Diagnostics go to stderr.

```jsonl
{"id":"a","type":"prompt","message":"Review the current changes"}
{"id":"b","type":"get_state"}
```

A successful input response has `data.disposition` of `started`, `queued`, or `handled` (consumed by an extension). A started activity later emits an `agent_settled` event with status `completed`, `aborted`, `stopped`, or `error`. Queued messages share the activity that delivers them. Journal events and stream updates arrive alongside responses. While working, the client can send `steer` or `follow_up` with a `message`, send `abort`, or query `get_state`. Keep stdin open until you want to stop the session. EOF initiates shutdown and journal saving.

A client that connects to a resumed session, or reconnects mid-session, can read what happened before it subscribed:

| Command | Fields | Response data |
|---|---|---|
| `get_state` | | `isStreaming`, `isCompacting`, `sessionFile`, `sessionId`, `sessionName`, `model`, `thinkingLevel`, `steeringMode`, `followUpMode`, `messageCount`, `pendingMessageCount` |
| `get_messages` | | `messages`: the context the next request would send |
| `get_last_assistant_text` | | `text`, or `null` when no reply has text |
| `get_session_stats` | | message and tool counts, `tokens`, `costStatus`, and `cost` when every request has usage and a price |
| `get_entries` | `since`: number of entries you already hold | `entries` after that count, `total`, and `head` (the index of the current route's leaf) |
| `set_session_name` | `name`; an empty string clears it | |

`sessionId`, `sessionName` and `thinkingLevel` are omitted when unset. `userMessages` counts typed inputs; `totalMessages` counts every message in the model context.

These commands change the running session. They are recorded in the session journal and never rewrite your saved defaults.

`clarook rpc --resume FILE` and `clarook once --resume FILE` continue with the model, thinking level and queue modes recorded in that session. A value given on the command line, or by a preset named there, takes precedence; stderr lists what was restored. Approval settings and extension lists are never taken from a journal.

| Command | Fields | Notes |
|---|---|---|
| `get_available_models` | | `models`: `provider` and `id` pairs |
| `set_model` | `provider`, `modelId` | Rejected while work is running, for a model outside the list, or when the provider has no key |
| `get_available_thinking_levels` | | `levels` the current model declares, or all six when it declares none |
| `set_thinking_level` | `level`: `off`, `low`, `medium`, `high`, `xhigh`, `max`, or `auto` to stop sending one | Applies from the next request |
| `set_steering_mode`, `set_follow_up_mode` | `mode`: `all` or `one-at-a-time` | |
| `clear_queue` | | Returns the removed `steering` and `followUp` texts. Messages queued by extensions stay |
| `compact` | `customInstructions` (optional) | Rejected while work is running; send `abort` first. Responds when compaction ends with `summary`, `tokensBefore`, `coversFrom`, `coversUpTo` and `strategy`. A session too short to compact gets `success: false` |
| `cycle_model`, `cycle_thinking_level` | | Move to the next choice. `model` or `level` is `null` when there is nothing to cycle to |
| `set_auto_compaction` | `enabled` | Switches between automatic and manual-only compaction |
| `set_auto_retry` | `enabled` | Turns automatic retry of a turn's request on or off (the `autoRetry` setting) |
| `abort_retry` | | Cancels the wait before the next retry and ends the turn. Does nothing when no retry is waiting |
| `bash` | `command`, `excludeFromContext` (optional) | Runs your own shell command, like `!command` in the terminal. Rejected while work is running. Responds with `content`, `isError`, `status` and `durationMs` |
| `abort_bash` | | Stops the running shell command only |
| `get_tree` | | `positions` with `event`, `parent`, `current` and `onRoute`, plus `head` |
| `get_fork_messages` | | User inputs on the current route as `position` and `text` |
| `export_html` | `outputPath` (optional) | Writes the session tree to a new local HTML file and returns its `path`. An existing file is never overwritten |
| `new_session` | | Starts a new session on the same connection, keeping the current model, thinking level and queue modes. Responds with `cancelled` |
| `switch_session` | `sessionPath` | Continues an existing session file with its recorded settings. A missing file leaves the current session untouched |
| `fork` | `position` from `get_fork_messages` | Opens a new session holding the route before that input, and returns the input `text` for editing |
| `clone` | | Copies the current route into a new session and switches to it |

The four session commands need an idle session with no background tasks; send `abort` and wait first. `cancelled: true` means an extension vetoed the change. After a switch, events come from the new session; use `get_entries` to load its earlier history. If the old session has been released and the new one cannot be prepared, the command fails and the RPC process exits with code 1.
| `get_commands` | | Extension commands, prompt templates and skills that a `prompt` can invoke as `/name arguments` |

`once` and `rpc` expand `/template` and `/skill` invocations the same way the terminal does. In `rpc`, a `prompt` that invokes an extension command runs it while idle and responds with `disposition: "handled"`.

Extensions can talk to the RPC client. `ctx.hasUI` is true, and `select`, `confirm`, `input` and `editor` emit a request on stdout and wait for the matching response on stdin:

```jsonl
{"type":"extension_ui_request","id":"…","method":"select","title":"Pick one","options":["first","second"]}
{"type":"extension_ui_response","id":"…","value":"second"}
```

Answer `confirm` with `confirmed: true` or `false`, and dismiss any dialog with `cancelled: true`. A dialog with a `timeout`, an aborted signal or a closed connection resolves as cancelled, and a late answer is ignored. `notify`, `setStatus`, `setWidget` (string lines only), `setTitle` and `set_editor_text` are sent without waiting. `custom` returns `undefined`; terminal-only methods do nothing. Tool approval with `--approve ask` is still refused in RPC.

## Embedded TypeScript SDK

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

## Development

Clone the repository, install dependencies and run Clarook from source:

```sh
git clone https://github.com/hirovel/clarook.git
cd clarook
pnpm install
pnpm tui
```

Before submitting changes, run:

```sh
pnpm check
```

Run `npm run check:package` to build and pack Clarook, install it in a temporary consumer, and verify the installed CLI, native search and session recovery with a local fake model. It downloads production dependencies from npm; it makes no paid model calls. CI runs this check on Linux, macOS and Windows, including the minimum Node version on Linux.

After changing a dependency or the package version, run `pnpm shrinkwrap` to regenerate `npm-shrinkwrap.json` from the installed versions; the package check fails when the file is out of date.

Compare configurations with real API calls from the source checkout:

```sh
pnpm evaluate validate evals/tool-descriptions.json
pnpm evaluate run evals/tool-descriptions.json .preview/evaluations/run-01
```

The experiment file sets the model, baseline, candidates, tasks and repetitions. Results include independent artifact checks, session records, CSV and an HTML report. `pnpm evaluate report <result-directory>` rebuilds the report without API calls. Each run needs a new output directory. Results apply to the tested model and tasks; configurations are never adopted automatically.

### Agent API migration (Unreleased)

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

## License

[MIT](LICENSE)

Adapted summary templates retain their [third-party notices](THIRD_PARTY_NOTICES.md).

Formerly Clari.
