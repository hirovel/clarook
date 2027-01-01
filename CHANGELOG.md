# Changelog

All notable changes to Clarook. The format follows Keep a Changelog; versions follow semver.
Design decisions behind each entry are recorded, with reasons and alternatives, in the internal architecture document.

## [Unreleased]

### Added

- `/trust` reviews the project resources of the current folder and trusts it without leaving the session. It opens the same page as at startup.
- In a trusted git repository, files that change while the model runs a shell command are listed in `/diff` as `changed while bash ran`, `/files` can restore them byte for byte, and a turn that changed files only this way is reviewed too when `review` is on. For this, `git status` runs before and after each shell command. Ignored files, files a git filter rewrites and commands that change more than 500 files are not covered; the manual lists the limits. Nothing sent to the model changes, and `fileHistory` turns it off.
- `clarook inspect` opens the inspector in a second terminal and follows a running session, or shows a closed one. It is read-only and updates after each reply, sub-agents included.
- Each row of the request list has a bar for that request's input, drawn against the largest of the session: solid came from the cache, light was read again. `/inspect usage` lists the five tool results that added the most, and the request that first carried each.
- The context figure in the status bar has a bar with a mark where automatic compaction starts. A compaction's card draws the replaced history and the summary at the same scale.
- An MCP server can ask you for input during a tool call. A form names the server and what it wants to know; you submit, decline or cancel, and the time you take does not count toward the tool timeout. Answers go to that server only and are not saved in the session. `once`, RPC and the SDK do not offer this to servers. Asking to open a web page is not supported.
- The progress an MCP server reports is shown while its tool runs, such as `34/120 · Fetching page 34`. It is not saved or sent to the model.
- You can write to a running sub-agent: open it in `/tasks` and type in the row at the bottom. The message is delivered before its next request, kept in its own log, and quoted in the result the main conversation receives. If the run ends before reading it, the page and the card say so and show the text.
- The status line shows how long the running tool has been running.
- A turn of 10 seconds or more ends with one line: duration, clock time, requests and estimated cost, including the sub-agents it started. Reopening the session shows the same line.
- On Linux and macOS, processes that a `bash` or `!` command leaves running are counted in the status line and listed in `/tasks`, where `x` stops the whole process group. On exit Clarook prints one line for each, with the command to stop it. It still stops none of them itself.
- `/inspect usage-all` and `clarook sessions usage` add up all saved sessions: a calendar of tokens per local day, then requests, tokens, cached share and cost by model and by project. Requests copied into forks, duplicates and sub-agents count once. A model without a price says `price unknown`, and a cost that leaves something out starts with `≥`. The numbers are read from the session files each time; nothing is stored.
- You can switch models while a turn is running, with `/model`, `set_model` over RPC or `setModel` in an extension. The request already sent finishes with the old model and the next one uses the new model. RPC clients no longer get an error for `set_model` during a turn. When a failed request is waiting for a retry, the switch ends the wait and the new model answers instead.
- `/inspect` opens on pages you can turn: `Tab` moves between requests, events, compactions, the timeline, composition and the overview pages, and each page updates while a turn runs.
- `/pipeline` shows about how many tokens compacting now would replace, or why nothing can be compacted. `/compact` writes the same estimate before it starts.
- A sub-agent in `/tasks` opens on its outcome: state, time, requests, cost, failure reason and result, or what it is doing now. IDs, paths and the full brief moved to **Details**. Its log is divided by request and drawn like the conversation; `Ctrl+O` shows every record.
- `t` on a request opens it on the timeline, and `Enter` on a timeline row opens that request.
- Long sessions stay fast: at 3,000 steps the work between two requests takes less than a fifth of the time it did, and it hardly grows with the length of the session. Resuming a session of 830 steps takes about a third less time and draws only what is on screen, a long reply is no longer drawn again from its start for every new piece, `/inspect usage` opens about five times faster, `/session resume` lists 300 sessions in half the time, and large `/diff` views, reads of large files and file lists are quicker.
- **Edit and resend** in `/session tree` goes back to just before one of your messages and puts its text and images into the input. The earlier route stays in the tree.
- Alt+R, or **Search earlier inputs** in the palette, searches what you typed in this folder in this and earlier sessions and puts the chosen text into the input.
- The mouse works on more than links in fullscreen mode: a click opens a folded step, opens one shortened result, or moves the cursor in the input. Clicking the heading of an open step, or the line of the call, folds it again.
- `@src/a.ts#20-45` attaches only those lines, and `#20` one line. The message says which lines it carries and how long the file is. This also works for files too large to attach whole.
- The palette has **Find in conversation**, for terminals that do not send Ctrl+Shift+F.
- Terminals that support the Program Status Protocol (OSC 7501) show whether a session is idle, working, waiting for you, done or failed. Only the session name, the title of the page that waits, or the first line of an error is sent. Nothing is reported to a terminal that does not answer the query, or inside tmux and screen.
- Terminals that support the Program Resume Protocol (OSC 7577) receive the command that reopens the session, so they can offer it after a restart. The interface removes `OSC7577_TOKEN` from its environment, so commands, MCP servers and extensions do not inherit it.
- `clarook sessions --open` lists the sessions open now in any project: what each is doing, for how long, the estimated cost and the directory. `--json` prints the same for scripts.
- Opening a session that is already open names the `clarook inspect` command that shows it read-only.
- The page that asks how to use a new model says how many tokens the next request re-reads and what they cost.
- `/diff` can show one turn at a time: `[` and `]` step through the turns that changed files, and `a` shows all turns. Edits made elsewhere between the turn's own changes are left out and marked.
- `/diff` has a third page, **Branch**: everything changed since the last commit shared with the base branch, committed or not. Git runs only in a trusted repository.
- Comment on lines in `/diff` with `c`, select several lines with `v`, and put all comments in the input with `s`. Nothing is sent until you send it.
- `n` and `p` jump between files in `/diff`. Scrolling a diff of 5,000 lines no longer slows down with its length.
- The line after a turn of 10 seconds or more says how many files and lines the turn changed; click it to open that turn in `/diff`.
- New key actions `app.diff.*`. If your key bindings put another dialog action on `[ ] a n p c v x s`, Clarook reports the conflict at startup; choose another key for one of them.

### Changed

- The area below the input is two lines. What Clarook is doing is on the left, the readings on the right; readings that do not fit are left out. The model and the git branch are written once, in the top line, together with the working directory. `statusWidgets` still chooses the readings, and a list of your own is never shortened.
- A tool call and its result share one line. `»` marks a running call; the same line then changes to `✓` or `✗` and gains the line count and the time. Results of calls that run at the same time appear under their own call.
- The last answer of each turn is no longer folded when newer steps arrive. Only the steps before it fold, to one line each, with the figures aligned on the right.
- Replies draw tables without a frame and code blocks without the fence lines. A wrapped line of code keeps its indentation.
- Dialogs, lists and inspector pages follow one layout: the same left margin, one faint line above a panel, one cursor and one color for the selected row, one ellipsis, and the same words for the same keys. `/diff` has line numbers, the columns of the request list line up, and the colors in the legend of the timeline match its bars. The cache hit of each request is visible at every width, compaction requests included.
- `/help` opens as a page at its first line, with the everyday commands first. The command menu uses the same order.
- The session lists use the first message you sent as the title and show the last one next to it. Enter continues the session with its recorded settings; `Alt+S` opens the other choices.
- Ctrl+C on the exit question exits.
- Esc during a turn puts messages that were waiting back into the input, in order and in front of a draft. They used to stay paused until `/session inputs`. The text comes back as you typed it, also with `Alt+↑`: `@file` and templates are no longer expanded, so sending it again does not attach a file twice.
- `clarook resume`, `continue`, `login`, `logout`, `install` and `remove` print the command to use and exit when at most one more word follows, instead of being sent to the model as a task. `clarook once -p "..."` still sends such a word.
- A queued message is quoted in its receipt, such as `Queued for the next step: also check the tests`, and the input hint names the key that brings queued messages back.
- `/model` marks models whose provider has no key. The session list shows local time. Leaving a saved session prints the command that continues it, such as `Continue it with: clarook -c`.
- Restoring files says `will be deleted` for files that did not exist at that point.
- `SYSTEM.md` and `--system-prompt` replace only the built-in role and rules. The instructions in `AGENTS.md` and `CLAUDE.md` used to be dropped with them; they are now sent, and memory too when it is on. `prompt.sections` applies to a replaced prompt as well: a list without `append` leaves out `APPEND_SYSTEM.md`. Set it to `env` to send your file alone.
- After you select a route in `/session tree`, the screen shows only that route, and one line says how many messages are on other routes. Before, messages the model no longer sees stayed on screen.
- An attached file takes one line in the conversation, with its path and length. Ctrl+O or a click shows it whole.
- Notifications say how the turn ended and how long it took, such as `failed · 12s`, and name the project folder. So does the window title. When the terminal never reports focus, a turn longer than 30 seconds notifies you; before, nothing did.
- `/help keys` lists every key by where it works, including the editor and scrolling keys.

### Fixed

- **Many large images no longer block a session.** When the images of a conversation add up to more than 25 MiB, the oldest are replaced by a note in the request; the session keeps them. When a provider rejects a request as too large, it is sent again with fewer images. Before, every later message failed, also after `/compact` or a restart.
- A session that began with a `!` command was titled `(image)` in the session lists, and had no title in `clarook sessions --open`. The title is now the command, such as `!git status`.
- When a provider answered with an error status and then stopped sending the text of that error, a request with an API key waited up to five minutes before it was retried. It now counts as stalled after the same time as any other reply.
- In the inspector, an error while recording a request was listed twice and the cursor stuck on the first entry. Events replaced by a provider's own compaction are shown as covered, not as sent. An edited command, sub-agent report or extension message shows the size of the original, not `0 tok`.
- `/goal`, `/loop` and `/btw` left out the amount when the price of the model was known only from startup. The line that reports a cache warm-up could use the price of the current model for a model with the same name from another provider.
- A reply that arrived in full is kept when the connection then stalls or breaks. Before, the whole request was sent again up to three times, and the reply was lost if each attempt ended the same way.
- An MCP sign-in is no longer lost when the authorization server takes longer than 15 seconds to renew it: the renewal finishes in the background and its token is kept. When the server has forgotten the registered client, the next sign-in registers a new one. A pasted callback address works without `http://`.
- An unreadable reply from an MCP command server ends the call at once with an unknown outcome instead of waiting for the timeout. MCP tools without parameters are declared with an empty `properties`, which some model servers require.
- `glob` and `grep` accept patterns that start with `./` and absolute patterns inside the search directory, and `glob` accepts `{a,b}`. Before, they answered that nothing matched.
- `clarook once` writes a reply to a pipe or a file only when it is complete, so text from a broken attempt that was retried no longer mixes with the answer. On a terminal it still streams.
- After a switch to another model, tool call IDs that the new provider would reject are shortened in the request. The session file keeps the original.
- Three more ways providers report a full context window lead to compaction instead of a failed turn. `Retry-After` with decimals is respected. A reply that announces a tool call but contains none is retried.
- Clicks on links and double clicks work in terminals that report mouse movement inside the pressed cell.
- `@path` is attached when punctuation follows it, as in `see @src/a.ts, then` or `(@a.ts)`, and when it follows Chinese, Japanese or Korean text without a space. Before, the file was left out without a word. Completion opens in the same places.
- Requests to a provider follow a redirect only within the same address. Before, a redirect to another host received the conversation, and with the Anthropic protocol the API key.
- Opening a long session with folding turned off takes about half the time.
- A damaged session file whose tool list or tool call cannot be read is reported when the session opens.
- `--resume` with a relative path no longer copies the whole conversation into the terminal's scrollback when the session opens.
- Approving a project's resources when Clarook starts puts its settings and theme in use at once, also when you resume a session. Before, a resumed session used neither until the next start, and a new session kept the old theme.
- Approving a project whose `settings.json` names extension files no longer ends the start with `was not prepared`.
- When you resume a session in a trusted folder, `--model`, `--effort` and the other options you give on the command line win over the project's settings, as the manual says.
- A failed command shows the end of its output, where the error is, and its exit code. Before, only the first 20 lines were shown. A folded step says how many of its calls failed.
- Notifications reach the outer terminal from inside tmux when `allow-passthrough` is on.
- `grep` failed with `search returned a result without a file path` when a matching line contained a lone carriage return or the U+2028 separator.
- `@src/a.ts:20` said nothing and attached nothing. It now says how to attach those lines.
- After `/files` restored something, typing a command replaces the suggested note in the input instead of being added to it.
- The review of a project's resources lists everything the folder can load once it is trusted: extensions named in its `settings.json`, extensions and packages when your own `extensionDiscovery` is `user` or `off`, and the `oauth` values of its MCP servers. Every value takes one line and shows control characters as escapes, so a file name cannot imitate another entry.
- Line breaks in a tool call's arguments are indented, so they cannot look like another call. Descriptions of skills and templates and folder names in the header no longer pass control characters to the terminal.
- `/tools` no longer counts tools that are not sent, and says why they are not.
- Clarook runs git only in repositories that git itself accepts as yours (`safe.directory`). With `projectTrust: always`, a repository that another user of the machine had placed in a parent folder was accepted.
- `clarook replay` no longer passes terminal control sequences from a session file's model names, errors and stop reasons to the terminal.
- Text you type right after sending a message no longer lands behind the text you just sent, which Enter would then have sent again. It was most likely while a large `@image` was being prepared.
- Where changes made by shell commands are not recorded, `/diff` and `/files` say so and why, and point to the working tree page.
- After you saved a key in `/login`, closing the model list with Esc left the session without that key until a restart. The current model now uses it at once; when the current model has no key, the first model of that provider is selected.
- An account without credit or quota (HTTP 402, or 429 with `insufficient_quota`) is reported as that, with adding credit or switching models as the next step, and is no longer retried.
- Stopping a request with Esc during a retry wait is no longer shown as a failed request. The status line shows the wait instead of `Receiving reply` after a connection drops midway.
- Retry lines show the provider's sentence instead of raw JSON, and the title of an HTML error page.
- When a sub-agent's process was killed and the sub-agent was continued later, `/tasks` no longer counts the later run's requests and cost in the killed run.
- `/login` → **Other provider** says the catalogue could not be downloaded, instead of claiming that every provider is already in the config.
- Submitting a command while reading history returns to the end, where its answer appears.
- The page that lists project extensions before the trust question continues with Enter and says so.
- Output with thousands of unfinished terminal control sequences no longer freezes the interface; 50,000 characters took two seconds to display.
- A sub-agent whose request failed but went on with a waiting message and finished is reported as finished, not failed.
- **A write that fails halfway no longer destroys the file.** When the disk is full or a quota is reached, `write`, `edit` and `/files` put the earlier contents back, and say so when they cannot.
- `clarook once` and `clarook rpc` attach images named with `@shot.png`, as the interface does, and say on stderr which files were not attached. Both used to drop them silently.
- `clarook once` prints the reply of a provider that sends no partial text; it printed nothing.
- When a command timed out or was stopped after its shell had already exited, Clarook sent `SIGKILL` to the shell's process group without checking it. The system may have given that number to another program by then. The signal is now sent only when a process seen at the shell's exit is still in the group.
- An edit you save while `write` or `edit` is still storing the earlier contents is no longer overwritten; the call returns an error instead.
- An exclusion in a package filter also applies when the package spells the path differently, such as `extensions//name.ts`.
- Package filters work on single prompts, skills and themes of a package that declares whole directories, and a pattern ending in `**` matches everything below it.
- Settings of the wrong type under `tools`, `facts` and `prompt` stop startup and name the file. `tools: "bash"` was ignored, and `facts.repeats: "off"` turned the fact on.
- Pressing Enter after `@file` and a space sends the message instead of inserting the first file of the directory.
- An MCP tool that asks for more input from the user returns an error instead of an empty success.
- The manual was checked against the program statement by statement; the ones that were wrong or missing are corrected.
- Code blocks in replies show hidden and direction-changing characters as code points, so the code you read is the code you copy.
- **A session no longer gets stuck on content a server rejects.** Half an emoji left by truncation, NUL bytes in command output or tool arguments, text blocks with only whitespace, and damaged PNG files stayed in the history, so every later request failed too. The first two are replaced in the request, blank blocks are left out, and a damaged PNG is re-encoded or reported instead of sent.
- Compaction no longer runs at every step when the system prompt, tools and recent history alone exceed the threshold. It waits until the history has grown by 10% of the threshold and says why once.
- Searching a directory that Clarook cannot enter ended the whole process; it is now a tool error. One unreadable subdirectory no longer empties `@` completion or fails `grep`: the results that were found are returned with the paths that were not read.
- **An MCP sign-in is no longer lost by accident.** An outage of the token endpoint, two Clarook processes refreshing at once, or a call cancelled during a refresh deleted the stored sign-in. Now only an explicit `invalid_grant` does, processes take turns, and a refresh finishes even when the call that started it is cancelled.
- MCP servers recover without `/reload`: a server that was down at startup or whose process exited is tried again at the start of a run, at most every 30 seconds to 5 minutes, and a restarted HTTP server gets a new session instead of a timeout on every call.
- An MCP call fails right away when the connection closes before the answer, and connecting to a server that answers errors without an id no longer takes 10 extra seconds. Empty events in a response stream are skipped, and an older tool list can no longer replace a newer one.
- MCP sign-in sends the configured `headers` to the server's own address, for servers behind a gateway, and accepts the `{tenantid}` issuer of Microsoft Entra.
- `grep` and `glob` ignore your ripgrep configuration file, which could hide files or rewrite matches. `glob` reports a missing directory instead of `(no matches)`.
- Parallel tool calls that share one `index` in a Chat Completions stream are kept apart instead of being joined into one broken call.
- Stop reasons in capital letters no longer fail a finished answer, and a `timeout_error` in the middle of an Anthropic stream is retried.
- An empty model catalogue from models.dev no longer replaces the saved one, which had reset context windows to the assumed 65,536 tokens.
- A bash command longer than the system allows reports its size and what to do instead of `spawn E2BIG`.
- `clarook once` starts each answer on its own line when the model speaks before and after a tool call.
- A bare URL ends where Chinese, Japanese or Korean punctuation begins, or text that directly follows the host, so the link opens the right address.
- Pasting a screenshot works in WSL when the image is a bitmap, when it is only on the Windows clipboard, or when `xclip` is missing. An empty Wayland clipboard is no longer an error, and pasting the path of a `.bmp` file attaches it.
- The `write` preview and `/diff` no longer count one line too many for a trailing newline or a previously empty file. File contents show invisible characters as code points, as command lines already did.
- Moving the mouse after using the wheel no longer scrolls in rxvt-unicode.
- `/diff` no longer shows a blank line after each changed line of a file with Windows line endings.
- `/diff` and the `edit` and `write` previews mark only the lines that changed when the changes in a file are more than 400 lines apart. Everything between them used to be shown as removed and added again.
- Ctrl+C while `--worktree` creates a worktree no longer leaves a half-made folder and a registration that git refuses to remove.
- When a check after an edit fails with long output, the model is told again where the full output is saved.
- `/diff` says so when the bytes that changed are not UTF-8 text, instead of naming the line ending.
- A sub-agent that ends without writing anything reports `No final reply was produced.` Before, with `scope: fork` or when resumed, it could hand an older answer to the main conversation as its result.
- A restore that deleted a file keeps its permissions when you undo it, such as the execute bit of a script.
- Text typed while Clarook starts is kept. Before, the first half second was lost.
- `Continue it with` on exit names the session file when `clarook -c` would open another session.
- With Claude models, thinking blocks without a signature are not sent back, and tool call IDs that repeat within a conversation are renamed in the request. Both made the server reject every later request.

### Security

- `/files` restores only files recorded with a fixed full path. Before, a prepared session file could make a confirmed restore write outside the project. Files outside the project are listed first with their full path, and the cursor then starts on Cancel.
- A session file with a damaged event is refused with the line that is wrong. Before, it could close the interface or end the start without a message.
- Names, paths and links that come from session files, packages and servers can no longer send control sequences to the terminal, in the window title, in command-line output or as hidden links. Links and images that an extension writes as raw control sequences are shown as text.

## [0.2.0] - 2026-12-26

### Highlights

- **See every request.** The inspector shows whether each request kept the previous one's prefix, and `/inspect timeline` shows where a turn's time and money went.
- **See and swap the parts.** `/pipeline` draws the session as eight stages with live readings and lets you change the choice at each stage.
- **Review and undo file changes.** `/diff` shows what changed, `/files` restores files to before any message.
- **Get an independent review.** `/review` checks your working tree on request; the `review` setting checks each turn that changed files.
- **Keep working toward a goal.** `/goal` continues until a condition holds, `/loop` repeats a prompt on an interval, and `/btw` answers a side question without changing the conversation.
- **Control cost.** The status bar shows the estimated cost, `maxCost` caps it, and `/inspect usage` names the tool definitions you pay for but never use.
- **Run sub-agents in the background.** The conversation continues while they work; `/tasks` shows and stops them.
- **Use MCP servers without filling the context.** Scripts call MCP tools in code mode, OAuth sign-in works, and `clarook mcp` manages servers from the shell.
- **Use more models.** `/login` offers about 300 providers from the models.dev catalogue, and `clarook llama` manages a llama.cpp router.
- **Extend it.** Extensions can add commands, tools, providers and interface parts; packages bundle them, and a TypeScript SDK and `clarook rpc` embed a session in other programs.
- **Find and branch sessions.** `/session tree` moves between routes, `--resume` opens a searchable list, and `--worktree` runs a session in its own git worktree.
- **A new terminal interface.** It has two themes that follow a dark or light terminal, inline images, Mermaid diagrams and keys you can rebind.

### Upgrading from 0.1.4

- **The config file created by 0.1.4 stops the start.** Clarook prints one line per retired key and exits with code 2. In `~/.clarook/config.json`, delete `approval`, `maxSteps` and `depth` from the top-level `subagents`, delete a top-level `approval` and `mcp.trustedProjects` if present, and set `"defaults": {}`. Then add back only the values you chose yourself.
- If you keep your old `defaults`, delete `approve` and change `"compactionPrompt": "pi"` to `"checkpoint"`, also in `presets`. The other values 0.1.4 wrote there keep the old defaults in effect.
- **Tool calls are no longer approved.** Every call runs with your account's permissions. Run Clarook in a container, a virtual machine or a dedicated user account, or gate calls from an extension. Remove `--approve` from scripts. See [Tools and safety](manual/tools.md).
- Sub-agent limits moved: write `subagents.maxSteps` and `subagents.depth` under `defaults`.
- `grep`, `glob` and `plan` are off by default. Set `"searchTools": true` and `"plan": true` under `defaults` to offer them again.
- The model now sees a list of your skills and loads one when it fits. Set `"prompt": { "skills": { "mode": "manual" } }` under `defaults` to load skills only yourself.
- MCP tools are called from code mode scripts by default. Set `"exposure": "direct"` on a server to declare its tools to the model as before.
- A project's `.mcp.json` loads when you trust the folder. Open the folder once and choose **Trust and remember**, or pass `--trust`. One-shot runs skip the servers of an untrusted folder and say so on stderr.
- New sessions are saved in `~/.clarook/sessions/<project>/`. Sessions in `./sessions/` are not moved. Set `"sessionsDir": "sessions"` to keep using that folder, or move the files.
- The command palette is on Ctrl+P (was Ctrl+K) and the context workbench on Alt+E (was Ctrl+E). On Windows and in WSL a follow-up is queued with Ctrl+Q (was Alt+Enter). To get the old keys back, see [Rebind keys](manual/terminal.md#rebind-keys).
- `/session fork` is replaced by `/session tree`, `/session extract` and `/session duplicate`.
- `clarook once` exits with 2 instead of 1 for an invalid config, a missing key or an unknown model, and with 1 instead of 0 when the reply was cut at the output limit. An unknown option such as `-x` is an error; put text that starts with `-` after `--`.
- `clarook` with redirected input or output runs one turn and exits. Use `clarook tui` to force the interface.
- A config value outside a setting's choices, a value of the wrong type or an unknown provider `dialect` stops the start with a message that names it.
- Extension tools that return a plain string must return `{ content: [{ type: "text", text }] }`, or be wrapped in `defineTool` from `clarook`. Imports from inside the package work only for its exported paths. See [Extensions](manual/extensions.md).
- A custom compaction module that calls the model passes `{ messages }` to `provider.complete` instead of the array.
- `PI_IMAGE_PROTOCOL`, `PI_HYPERLINKS` and `PI_TRUE_COLOR` are no longer read. Use the `inlineImages` setting, and `COLORTERM=truecolor` for 24-bit color.

### Added

**Requests, context and cost**

- `/inspect timeline` shows one turn on a time axis: model requests, tools, retries, compactions, side questions and sub-agents, with duration and cost. `[` and `]` change the turn, `+` and `-` zoom. HTML exports contain the same chart.
- The request inspector shows a prefix and cache label for each request (`prefix changed at message 2 (context edit) · cache 3%`), a summary of what changed since the last one, and the layout of the request body.
- `/inspect usage` splits usage by session, lists tools and skills that were declared but never called with the setting that removes each, and lists large cache misses.
- The status bar shows the estimated session cost, including sub-agents, and why the cache hit rate fell. Leaving the interface prints a one-line total.
- `maxCost` (`--max-cost USD`) stops the session at an estimated cost, sub-agents included. It needs a model with a known price.
- A line above the input warns when the prompt cache has probably expired and what the next request will re-read. A line under a request reports a cache miss. The first needs `promptCache` on the model.
- `cacheRetention` (`short` or `long`) asks the provider to keep the prompt cache longer. `cacheWarming` (`streaming` or `idle`, off by default) refreshes the cache before it expires when that is estimated to save money. See [Models](manual/models.md).
- `e` in the context workbench edits the selected message.
- `/pipeline` shows the stages Input, Instructions, Context, Compaction, Request, Model, Tools and Loop. Enter on a stage lists the alternatives. The `parts` setting (`--part SLOT=NAME`) picks between several extensions that supply the same part.

**Compaction**

- `summary` is a new strategy and the default: it updates a structured checkpoint and keeps recent messages. `native` uses the provider's own compaction on OpenAI Responses.
- `compactionTiming` (`--compaction-timing`) checks after a turn as well as before each request, or only `before-request`.
- A summary ends with a line that tells the model where the original history is, so it can look up lost details. `compactionLogPointer` (`--compaction-log-pointer`) turns it off.
- `compactionAppendCallPaths` (`--compaction-append-call-paths`, off by default) adds the paths of read and edited files to `llm` and `pipeline` summaries.

**Work and review**

- `/diff` shows the files changed by `write` and `edit` in this session. Tab opens the git working tree; git runs only in a trusted repository.
- `/files` restores files to before any message and can undo the last restore. `/session tree` can restore files with a route. Changes made by shell commands, sub-agents or you are not covered. `fileHistory` (`--file-history false`) turns the saved copies off.
- `/review` asks a fresh reviewer to find defects in uncommitted changes. `/review base REF` covers everything since a branch point, `-- PATH` limits it to paths, and `REVIEW.md` files give it rules.
- `review` (`--review changes`, off by default) has a fresh reviewer check each turn that changed files and send objections back to the agent once. `reviewModel` (`--review-model`) picks its model.
- `/goal CONDITION` starts rounds until the model finds that the condition holds. It pauses on Esc, on errors and after three rounds without progress. `/goal clear` ends it.
- `/loop INTERVAL PROMPT` runs a prompt, template or skill every 60 seconds to 24 hours while the interface is open. `/loop stop` ends it.
- `/btw QUESTION` answers a side question in an overlay, also during a turn. It reuses the prompt cache and adds nothing to the conversation.
- `afterEdit` (`--after-edit COMMAND`) runs your type check or linter after each edit and shows failures to the model.
- `--worktree [NAME]` runs the session in a new git worktree and branch in `.clarook/worktrees/`. It is removed on exit when nothing would be lost. `.worktreeinclude` lists ignored files to copy in.

**Sub-agents**

- The model can start tasks in the background, wait for them, check them and cancel them. `/tasks` shows results, logs and cost; `l` opens the log, `x` stops one run and Shift+S stops all.
- `subagents.completion` (`--subagent-completion`) chooses whether a finished background task starts a reply (`continue`, default) or waits for you (`notify`). `subagents.maxConcurrent` (`--subagent-max-concurrent`) limits parallel tasks to 20 by default.
- `--subagent-max-steps` and `--subagent-depth` set the step and nesting limits, which are also in `/settings`. See [Sub-agents](manual/subagents.md).

**Code mode and MCP**

- Code mode lets the model write a JavaScript script that calls several tools and returns only the result. It is available when an MCP server uses it, or always with `codemode.availability: on`.
- The settings are `codemode.availability`, `mode`, `store`, `memoryLimitMiB`, `timeoutMs`, `maxWorkers`, `queueTimeoutMs`, `maxOutputTokens` and `inlineBudget`, with matching `--codemode-*` options. See [Code mode](manual/codemode.md).
- With an official OpenAI key, scripts can also generate and edit images and classify text. Models marked `"classifier": true` classify through any `openai` provider.
- Each MCP server has an `exposure` (`--mcp-exposure`): `codemode` (default), `direct`, `deferred` (found through tool search) or `hidden`. `toolExposure` (`--mcp-tool-exposure`) sets it per tool.
- `/mcp` shows servers, their state and tools. `/mcp login SERVER` and `clarook mcp login SERVER` sign in with OAuth.
- `clarook mcp add`, `remove` and `list` manage servers from the shell. `list` exits with 1 when a server fails.
- The model can list and read the resources of MCP servers.

**Models and providers**

- **Other provider…** in `/login` adds a provider from the models.dev catalogue to the config. **Remove a saved key…** deletes a stored key.
- `/model`, Ctrl+P and `/settings` also list catalogue models for DeepSeek, Anthropic and OpenAI when you have a key.
- `--model` takes part of a name (`--model sonnet`) and an effort suffix (`provider/model:high`). `modelCycle` lists the models to rotate through with a key you bind.
- Clarook starts with the first provider that has a key when you have not chosen a default model and DeepSeek has none.
- `dialect` has new values that send the effort level in each server's format: `openrouter`, `qwen`, `zai`, `together`, `string-thinking`, `enable-thinking`, `baseten` and `chat-template` (with `chatTemplateArgs`).
- OpenAI Responses providers can use a WebSocket: set `transport` to `websocket`, `websocket-cached` or `auto`. `websocketConnectTimeoutMs` limits the connection time.
- A provider can set `requiresApiKey: false`. A model can set `imageInput`; models without image input get a short placeholder instead of the image.
- `clarook llama` and `/llama` connect to a llama.cpp router and list, load, unload, search and download models. They read `LLAMA_BASE_URL`, `LLAMA_API_KEY` and `HF_TOKEN`.
- `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` apply to all requests.
- `offline` (`--offline`) stops the release check and the catalogue refresh. `clarook update --models` refreshes the catalogue on request.
- `autoRetry` (on by default) can be turned off to end a turn at the first temporary provider error.

**Tools**

- `read` returns images to the model, and `@image.png` in a message attaches the image. Large images are scaled down, BMP is converted and rotated photos are turned upright.
- `bash` shows its output while it runs.
- `searchTools` offers `grep` and `glob`. `powershell` offers a PowerShell tool on Windows; `CLAROOK_POWERSHELL` names the executable.
- `--disable-tools a,b` leaves built-in tools out of one run.
- `read` and `edit` find macOS file names that differ only in accents, spaces or apostrophes.

**Instructions, skills and templates**

- `SYSTEM.md` and `APPEND_SYSTEM.md` in `~/.clarook` or a trusted project's `.clarook` replace or extend the system prompt.
- A trusted project can carry `.clarook/settings.json`, which overrides your `defaults`, and `.clarook/themes/`.
- `projectTrust` (`--project-trust ask|always|never`), `--trust` and `--no-trust` decide whether a folder's extensions, packages, settings, prompts, themes and MCP servers load.
- Skills are also read from `~/.agents/skills`, the project's `.clarook/skills` and `.agents/skills` in parent folders up to the repository root. Nested skill folders are found, and ignore files in a skills folder are respected.
- Clarook reads `~/.claude/CLAUDE.md` and Claude Code commands. `prompt.claudeInstructions` and `prompt.claudeCommands` (`--no-claude-instructions`, `--no-claude-commands`) turn them off.
- `AGENTS.override.md` replaces the other instruction files of its folder. `AGENTS.MD` and `CLAUDE.MD` are read too.
- Templates accept default values and ranges (`${1:-default}`, `${@:2}`) and show their `argument-hint`. `clarook once` expands templates and skills.
- `/resources` lists the loaded skills, templates, extensions, providers, MCP servers and instruction files, and what was skipped and why. See [Prompts](manual/prompts.md).

**Sessions**

- `/session tree` (or Esc twice on an empty input) browses all routes of a session, switches between them, labels them and can summarize the route you leave. `doubleEscape: none` turns the key off.
- `/session extract` copies one route to a new file and `/session duplicate` the whole tree.
- The resume list searches the full text, including quoted phrases and `re:` patterns. Ctrl+N shows named sessions, Ctrl+W filters by folder, Ctrl+O changes the order, Alt+R renames and Ctrl+D deletes.
- `-c` and `-r` are short for `--continue` and `--resume`. `--resume` without a file opens the list, and it also accepts the start of a file name or a session ID. `--name` and `/session name` name a session.
- `/session export` and `clarook sessions export` write a standalone HTML page. `/session share` uploads it as a secret GitHub gist after asking.
- `/session directory` moves a session to another folder. `clarook sessions` has matching `name`, `directory`, `extract` and `duplicate` commands.
- `sessionSync` (`--session-sync full|turn|off`) sets how often the session file is forced to disk.
- After a crash or a lost terminal, the next start says why the last run ended and how to resume it. See [Sessions](manual/sessions.md).

**Terminal interface**

- The `theme` setting has `eagle` (default), `raven` and `system`. Your own themes go in `~/.clarook/themes/` and reload when saved. `clarook themes` lists and previews them.
- `animation` (`smooth`, `steady`, `off`) sets the motion. `redraw: rows` helps terminals that measure characters differently.
- Images are drawn in terminals with the Kitty or iTerm2 protocol. `inlineImages` and `imageWidthCells` control this.
- Mermaid blocks are drawn as text diagrams (`mermaid`: `streaming`, `final` or `off`). Code blocks are colored by language.
- `keybindings` in the config rebinds keys. `/help keys` lists the current ones.
- New keys: Ctrl+G opens the draft in `externalEditor` (`--external-editor`, otherwise `VISUAL` or `EDITOR`), Ctrl+L picks the model, Alt+T changes the effort, Ctrl+X copies the last reply, Alt+Up takes queued messages back (Alt+Q on Windows and in WSL) and Ctrl+Z suspends to the shell (not on Windows).
- `steeringMode` and `followUpMode` (`--steering-mode`, `--follow-up-mode`) deliver queued messages one at a time (default) or all together.
- Tab completes the arguments of commands such as `/model`, `/session` and `/set`.
- Up recalls your earlier messages after a resume.
- Pasting images and text works from the macOS clipboard. This has not been tested on a Mac.
- Familiar commands from other tools, such as `/clear` or `/export`, answer with the Clarook command to use. See [Terminal](manual/terminal.md).

**Command line, packages and embedding**

- Piped input is placed before the task: `git diff | clarook "Review this change"`. Text on the command line becomes the first message in the interface.
- `clarook update` updates Clarook and prints the changes. `selfUpdateCommand` sets another package manager. `clarook --version` (`-v`) prints the version.
- `clarook packages install`, `remove`, `list` and `update` manage packages of extensions, skills, templates and themes from npm, git or a folder. `--local` declares a package for the project. See [Packages](manual/packages.md).
- Extensions are found in `~/.clarook/extensions` and a trusted project's `.clarook/extensions`. `extensionDiscovery` (`--extension-discovery all|user|off`) limits this. `--extension` also takes `npm:` and `git:` sources.
- `/reload` loads changed extensions, skills, templates and themes without restarting.
- Extensions can add commands, options, shortcuts, providers, virtual models, MCP servers, themes, dialogs and widgets. They can also change input, requests, tool calls, results and compaction, and can be written in TypeScript. `extensionOptions` stores their options.
- `inputErrorPolicy` (`--input-error-policy`, default `stop`) and `lifecycleErrorPolicy` (`--lifecycle-error-policy`, default `continue`) decide what happens when an extension hook fails.
- `clarook rpc` controls a session from another program over JSON lines. See [RPC](manual/rpc.md).
- The package exports a TypeScript SDK. `createDefaultSessionHost` opens a session from your configuration. See [SDK](manual/sdk.md) and `examples/`.
- `/settings` also shows `extensions`, `systemPromptFile` and `appendSystemPromptFile`.
- The user guide is split into pages in `manual/`, in English and Chinese, with a container recipe, a terminal setup guide and tables of environment variables and provider fields.

### Changed

**Defaults**

- `compaction` is `summary` (was `llm`), `compactionPrompt` is `checkpoint` (the new name of `pi`), and `compactionMaxTokens` is `0`, the provider's limit (was 13,107).
- `preservation` is `auto` (was `tokens 20000`): the smaller of 20,000 tokens and a quarter of the window, so models with small windows can compact.
- `plan` is off, `prompt.skills.mode` is `auto`, and `prompt.skills.sources` includes `user-agents` and `project-clarook`.
- `statusWidgets` includes `cost` and `branch`. `showCostEstimate` now only adds details to `/inspect usage` and JSON summaries.
- Changes to `prompt.skills.*` apply at the next start instead of at once.
- The config file created on the first start has an empty `defaults`, so later changes to built-in defaults reach you.

**Model input**

- The system prompt and tool descriptions are shorter. Environment facts moved out of the system prompt, so its cached copy can be reused across folders and days.
- Repeated lines in shell output are folded before they reach the model. When output is cut, the note tells the model to search the full copy.
- `edit` takes a list of replacements for one file and applies all of them or none.
- `write` refuses to overwrite a file that changed on disk after the model last read or wrote it.
- Each `bash` call starts in the session's folder; `cd` no longer carries over. Commands get a closed standard input, so a prompt for input no longer hangs.
- `bash` returns when the shell exits. Background processes such as `npm run dev &` keep running, also after Clarook exits.
- Generated MCP tool names are at most 64 characters. Update rules that name longer ones.
- Text and images in tool results keep their order for all providers.

**Reliability and speed**

- Temporary provider errors are retried three times with waits of 2 to 60 seconds (was two retries of up to 8 seconds). A stream that breaks in the middle is retried too.
- MCP servers connect in the background while the session starts. A failed server no longer stops the session unless it is `required`.
- The interface and `--help` start faster, and a 10,000-event session opens in about 0.3 seconds instead of 3.4.
- Session files are forced to disk at the end of a turn and once a second. After a power loss the last second can be missing; `sessionSync: full` restores the old behavior.
- Request recordings are compressed and much smaller.

**Interface and command line**

- Ctrl+C clears a draft before it asks to exit. Ctrl+K deletes to the end of the line and Ctrl+E moves there. Undo is Ctrl+Z on Windows and Alt+Z in WSL.
- The built-in model list is up to date and includes Claude Opus 5.6 and Claude Sonnet 5.6.
- `/settings` groups settings by everyday use, and typing in `/model` filters the list.
- After an `edit`, the transcript shows the applied change with line numbers.
- `@` completion puts the closest file name first.
- Terminals that do not report 24-bit color get the nearest of 256 colors.
- Links in replies are clickable only for web and mail addresses, `file:` URLs and existing files in the session folder.
- `--continue` opens the last written session of the current folder and skips empty ones. Resuming works from any folder and keeps the session's project folder.
- Signals are recorded as interruptions: `clarook once` and `clarook rpc` exit with 129, 130 or 143, and closing the terminal ends the interface with 129.
- `clarook once --resume` continues with the model and effort recorded in the session; options on the command line win, also in the interface.
- `clarook once` names the session file also when a request fails. `clarook once --json` reports usage for failed runs too, and `ok: false` when the reply was cut.
- `clarook sessions` rejects unknown options with code 2, and `clarook replay` exits with 2 for wrong arguments. Starting in a deleted folder prints one line and exits with 2.
- Deleting or pruning a session also deletes its sub-agent sessions, which are no longer listed or counted on their own.
- An unknown key in the config is reported at start with the nearest known key.
- The npm package pins all its dependencies and no longer depends on `@earendil-works/pi-tui`.

### Removed

- Tool approval: the `approve` setting, `--approve`, `/set approve`, the approval dialog and the `approval` rules.
- The separate `.mcp.json` approval and `mcp.trustedProjects`. Project trust replaces them.
- `/session fork`.
- `pnpm evaluate` in the source repository.

### Fixed

- Context overflow errors from many more providers and local servers now compact and resend instead of ending the turn.
- Chat Completions: streams that end with `[DONE]` finish without waiting for the connection to close, a missing `finish_reason` is accepted, tool calls with empty arguments run, and invalid token counts are ignored.
- A provider that sends an error status and then stalls no longer hangs the request.
- Usage reported by failed or cancelled requests is counted, and costs use the catalogue price when the config has none.
- Thinking from another model, or signed under changed tool definitions, is no longer sent back to a provider that would reject it.
- Compaction no longer applies a summary when the context was edited while it was being written, and says why when it changes nothing.
- `edit` handles files that mix CRLF and LF. `read` lists folders that contain dangling links.
- `bash` reports a missing working directory, the signal that ended a command, and a full temporary directory in plain words.
- On Windows, Clarook finds Git Bash through `git` on `PATH` and never picks the WSL launcher.
- MCP servers that fail to start report their exit code and last error line, and a server that exits early no longer ends a one-shot run. Tool list changes during a refresh are no longer lost. A server that prints something that is not a valid message no longer ends Clarook.
- An MCP tool with parameter names that a provider rejects no longer makes every request fail.
- `@` file completion works without an extra search program, and Enter on a completed path no longer sends the message.
- Copying works for text and images on the Linux clipboard, according to what the clipboard offers.
- Cursor keys keep the screen column in lines with Chinese or emoji, and editing or pasting very long text is fast.
- Changing the window width while reading earlier messages keeps your place in fullscreen mode, and leaving it prints the whole conversation.
- Markdown tables follow their column alignment, and HTML comments are hidden.
- Model search ranks by the best match, so `opus55` finds Opus first.
- Interrupted or stopped turns keep queued messages paused until you continue.
- One unreadable line no longer hides a session from the list, and `sessions prune --keep` rejects invalid counts before deleting anything.
- A failing extension is named in the error.
- Key hints show the keys you bound.

### Security

- Clarook no longer runs `git` when a session starts, because a repository's own configuration can make git run a program.
- Instruction files, skills, templates and commands that link outside their project are not read, and `remember` does not write through such links.
- Resuming a session file no longer loads extensions, compaction modules or prompt files named in it.
- `grep` and `glob` no longer treat file names that start with `--` as options, which could run a program.
- API keys and MCP credentials that appear in error messages are masked before they reach the screen, the model or the session file.
- Text from models, tools, servers and project files can no longer send control sequences to the terminal, for example to write the clipboard.
- MCP sign-in is refused when the server's metadata names another service. Remote MCP redirects are followed only within the same address or from http to https on the same host.
- An MCP server can no longer exhaust memory with an endless line of error output, and saved MCP images and audio cannot be written outside the session folder.
- The data folder is created readable by your user only. For an existing one, run `chmod 700 ~/.clarook`.

## [0.1.4] - 2026-10-26

### Added

- Add editable Pi, Codex, ZCode and OpenCode text-compaction reference compositions. New defaults use the Pi reference; explicit saved settings keep precedence. Show each composition's values, full prompt, summary format and implementation differences in setup.
- Configure summary templates, output limits and application conditions independently. Record per-call output limits for request reconstruction. Keep truncation and cancellation checks, and retry overflow only after context reduction.

- Add a source-checkout evaluation module for fixed-model configuration comparisons, independent artifact checks and recorded sessions. Export per-task results, paired resource differences and filterable evidence to HTML and CSV. Report missing data and invalid runs separately; never adopt a configuration automatically.
- Configure early compaction with `compactionRatio` in setup, presets or `--compaction-ratio`. Keep it off by default; offer 0.8 as an adjustable starting point. Use the earlier of the ratio and context reserve, and explain summary loss and additional requests.

### Fixed

- Keep skill settings aligned with the selected session composition. Old setting events no longer override current startup values or subsequent skill changes.
- Count plan reminders from recorded plan decisions instead of treating ordinary user text starting with `[plan]` as a reminder.
- Reject exceptional or unknown Chat completion reasons before executing tools, and preserve visible Chat refusal text. Retain output usage reported at Anthropic stream start.
- Parse complete SSE events across LF, CRLF and CR boundaries, including multiline data. Complete MCP requests as soon as their matching result arrives; report malformed responses instead of ignoring them.
- Keep MCP tool identities distinct after name sanitization and validate a refreshed catalog before replacing its tools. Correct recursive glob patterns such as `**` and `src/**`.
- Calculate preservation budgets and old-tool clearing from the current context projection, including edits, exclusions and previous compactions. Mark only the actual overflow retry as `overflow-retry`.
- Prepare saved input and start the new interface before committing a session switch. Corrupt input snapshots or terminal startup failures preserve the target context and the previous draft; failed views release their subscriptions and terminal.
- Restore unfinished plans to the next model input after manual compaction, matching automatic compaction.
- Reject non-finite preservation budgets, unknown saved compaction methods and invalid summary-template selections before changing settings. Saving an external strategy path does not execute it.
- Check compaction growth against the application condition recorded at that point in the session. Do not treat a permitted complete summary as a failed size-reduction check or infer missing history from current defaults.
- Preserve visible Responses refusal text in streamed replies and completed responses. Merge complete snapshots without repeating text, and retain the existing message, usage and stop behavior.
- Recheck the reference implementation when evaluation cannot grade an artifact. Count artifact loading failures separately from an unavailable verifier, preserve both reports, and do not rerun the model.
- Distinguish the host shell from the built-in Bash tool in environment instructions so a PowerShell host does not imply that tool commands use PowerShell syntax.
- Keep the compaction threshold in the status bar aligned with the current reserve setting. Restore automatic preservation without freezing the previous model's window; changing models recalculates the built-in tail budget.

### Changed

- Rename the project, command and package to Clarook / `clarook`. Use `.clarook`, `CLAROOK_*`, `user-clarook` and `clarook-detailed` for new setups. Remove old entry points without compatibility aliases or migration code. Preserve historical session content.
- Remove skill-specific tool preapproval. Manual and automatic skills use the session's existing approval rules; `allowed-tools` metadata no longer changes permissions. Keep skill queuing and explicit session-wide tool approval.
- Center the English and Chinese READMEs on context visibility and control. Explain how to review the next input, edit it, and check the captured request after sending.

## [0.1.3] - 2026-10-08

### Added

- Expand `edit` replacement previews and `write` submitted content in the received inspector. Keep complete arguments and tool results adjacent, label success, error, unknown and missing results, and preserve recorded content and model input.
- Search all saved sessions in `/session resume` by the latest user message, model or path. Show task text first, keep full metadata in the selected detail view, and preserve the existing setup selection and draft on cancellation.
- Show Shell mode with include/exclude context choices in the input footer. `!command` and `!!command` execute on Enter, including pasted and fullwidth prefixes. `/shell` prepares input; Shift+Tab switches scope and idle Esc keeps the text for chat. Keep complete key/action pairs together when narrow windows wrap hints.
- Run user commands from chat: `!command` adds the result to the next context; `!!command` saves and displays it locally. Show the scope before execution. Reuse Bash capture and the existing running lifecycle; keep busy commands as drafts without calling the API or queueing them. Restore unfinished commands as unknown without rerunning them. Windows cancellation reports unverified descendant termination.

### Changed

- Show one compact identity per tool call in the received inspector. Label arguments, original output and model results by role; keep the selected call visible while paging. Preview argument fields when folded and preserve the complete JSON when expanded.

- Group each received tool call with its arguments, original output and model result. Use thin dividers and explicit result states; preserve selection while evidence arrives and keep unmatched records visible.
- Clarify that the session log keeps messages, tool results and context changes; not every interface action is saved. Keep approval reasons in the existing tool results without adding a separate approval history.
- Remove single-letter menu shortcuts. Show model scope, session setup, settings actions, pending-input actions and shutdown actions explicitly. Arrow keys or numbers select; Enter confirms. Keep letters available in search and text inputs.
- Page through the fullscreen transcript with PgUp/PgDn, including long replies. Use Shift+PgUp/PgDn to select a request for folding. Keep menu paging and draft editing separate; update help and both READMEs.
- Keep the editing cursor, Apply/Cancel actions and controls visible in short text-editor dialogs. Shorten explanatory text to fit, retain clipboard failure notices, and restore the full view when resized.
- Make input hints describe the current Enter and Esc actions. Reserve room for input and controls in short fullscreen terminals, shorten status readings without changing widget settings, and restore them when the window grows.
- Keep request bodies in place while folded so replies arriving during a run remain available when expanded. Show selection on open request titles and skip leading blank lines when jumping to a request.
- Use the same gold highlight and `›` cursor across menus, settings and inspectors. Keep expansion markers and keyboard behavior; avoid wrapping padded approval choices in narrow terminals.
- Share setting mutations between menus and commands. Keep current-session changes and saved defaults distinct, and report failures without interpreting display text.
- Use one recording path for regular and compaction requests, including adapter inputs, HTTP attempts, retries and failures. Keep their response handling separate.
- Fix inspector pagination and section scrolling. Reserve room for selected content and controls before fitting optional headers in short terminals; keep edit state and read-only reasons visible.
- Show gaps between context event IDs as folded log groups. Inspect individual records and JSON, then return to the selected group; keep model input unchanged.
- Distinguish request numbers from event IDs and state when context actions take effect. Label token units, relative size and small percentages; show unchanged text separately from measured cache hits.

### Fixed

- Attach quoted file paths containing spaces. Preserve valid UTF-8, BOM and line endings; skip invalid UTF-8 with a visible reason instead of silently replacing bytes. Keep path deduplication, complete recorded input and the existing 50 KiB limit.
- Keep rate-limit and server-error hints factual when retries are disabled. Retry history remains available in the request records.
- Keep errors from a new operation visible after an earlier request failed. A previous request error no longer suppresses a later manual compaction failure.
- Preserve failure text across custom subagent runners, extension initialization, settings saves, session switches and text editing. String and null rejections no longer hide the cause or replace it with a secondary error; failed work keeps its existing recovery and cleanup behavior.
- Convert non-Error tool failures to text before recording and returning them to the model. A custom tool rejecting with a string or null no longer breaks the next request.
- Finalize received text and thinking when a streamed request fails. Keep the incomplete response visible and separate from later replies without adding it to model context. Ignore late display callbacks after the interface stops while preserving received records.
- Batch thinking display updates with reply updates using the existing frame timer. Keep the first fragment immediate and the final message complete; release pending display work on completion and UI shutdown.
- Resolve Windows `taskkill.exe` from the system directory so cancellation does not depend on PATH. Keep failures visible and descendant termination unverified.
- End local Bash waiting after `taskkill` returns on Windows, including cancellation and timeout. Keep captured output, detach inherited pipes and report an unknown outcome without claiming descendants have stopped. Preserve the original cancellation timing test.
- Remove terminal control sequences from displayed tool output, command and file previews, model text, retry notices and extension errors, including subagent views. Preserve original events and model inputs, application colors, file links and explicit copy actions.
- Keep carriage-return progress fragments on separate display lines. Show control characters explicitly in original-message, tool-definition, HTTP JSON and event JSON inspectors without changing the recorded or transmitted content.
- Keep missing tool-result notices visible before long call IDs in narrow received views. Do not infer that a missing result is still running.
- Show every tool result in the received inspector, including denied calls, unknown tools and invalid arguments without captured output. Keep original output separate and match it by call ID.
- Cancel pending tool approvals when the turn is interrupted. Close the prompt, stop waiting and mark unexecuted calls as interrupted, including inherited subagent approvals; preserve drafts and queued input during shutdown.
- Keep approval actions visible with long tool names and denial reasons in short terminals. Page through complete parameters and reasons, preserve the parameter reading position when returning, and send the full reason to the model.
- Parse copied code blocks with the Markdown parser already used by the terminal UI. Handle tilde fences, longer fences, nested blocks and indented code; keep whole-reply copies unchanged.
- Let unknown tool results use the normal fold and unfold controls. Keep their status, recorded reason, duration and recovery entry visible without changing execution or retry behavior.
- Open the selected transcript request's received content with Ctrl+R. Keep the latest-request list when no request is selected, and preserve the draft and reading position when returning.
- Format context-window tokens consistently in the header, status bar and inspectors; remove the header's separate 1024-based conversion.

## [0.1.2] - 2026-10-01

### Changed

- Publish Clari as `@hirovel/clari` on the npm registry. Use `npm install -g @hirovel/clari@latest` for installation and updates, and `npx @hirovel/clari@latest` for temporary use. Keep the `clari` startup command. Check the npm `latest` version at startup so the update notice matches the installation source. Keep the prebuilt GitHub Release package as an alternative; uninstall the old unscoped package once before upgrading from 0.1.0 or 0.1.1.

## [0.1.1] - 2026-09-30

### Added

- Check for a newer stable GitHub release asynchronously after TUI startup. Show a manual update command without changing input or model context. Add `checkUpdates` to saved settings and presets, startup flags, and `/help update`. Limit the check to three seconds; failed checks leave normal operation unchanged.

## [0.1.0] - 2026-09-30

### Changed

- Distribute a prebuilt installation package through GitHub Releases. Document permanent installation, startup and manual updates in both READMEs. Add repository metadata and remove the npm publication block; keep updates outside the running agent.

- Document `clari` as the startup command for installed copies. Distinguish terminal `--help` from in-app `/help` in both READMEs, and include the npx help command.

- Remove the renderer-export caption from both READMEs. State the first-launch login steps, Enter to send, Esc to interrupt and `/quit` to exit.

- Adopt the MIT license. Introduce API inspection, context editing and configurable presets with three highlights in both READMEs. Add concise usage sections for expanding recorded content, editing context, configuring components and resuming tasks. Replace acceptance stories and old screenshots with one setup preview exported from the terminal renderer.

- Show each setup component with its name and key values, separated by thin rules. Keep summaries scoped to the current session or saved defaults. Fit navigation to rendered row heights, page by visible items and wrap scope hints on narrow terminals. Preserve existing setting actions and draft input.

- Keep the tail and input marker visible when typing long paths, values or preset names in the setup view. Slice by terminal columns for wide characters; preserve the complete value.

- Configure skill discovery directories in `/settings prompt.skills.sources`. Keep four enabled defaults, toggle sources, add custom paths, and remove custom sources without deleting files. Apply source changes during future session preparation, keeping current tools and saved instructions unchanged. Save source choices with defaults, presets and session setup. Preserve spaces in typed setting values.

- Treat failed Responses terminal events as errors even when details are missing, and reject incomplete responses for reasons other than the output-token limit before handing over tool calls. Keep existing truncation recovery. Use English for fixed tool-validation and stream-error text.

- Recognize nested transport error codes when deciding retries and classifying failures. Stop automatic replay after streamed text or reasoning, across all three provider adapters; preserve the received bytes and pause pending input after failure.

- Include underlying error codes in network failure text for retries, final errors, recorded HTTP attempts, login verification, model listing and `once` output. Preserve the original error and retry policy; do not expand nested diagnostic bodies or request objects.

- Report individual `@path` attachment read failures without losing the input or other readable attachments. Read each accepted file once for both binary detection and text; keep the existing 50 KiB limit and literal treatment of missing paths.

- Keep the TUI available when a prompt-template directory or file cannot be read. Show the source path and reason, continue loading normal templates, and preserve the existing project-over-user precedence.

- Show all four skill discovery locations and their order in `/inspect skills` and CLI help. Report unreadable directories, unreadable skill files and duplicate names without preventing other skills from loading. Keep the existing first-name-wins order. Reclaim temporary artifacts in skill, parity, registry, Responses and edit-tool tests through the existing test isolation root.

- Page through help and other main-screen output with PgUp/PgDn before the first request. Keep step selection once requests exist. Isolate project MCP test sessions in their temporary directory.

- Run the default Vitest suite with at most two worker processes. Keep all tests and existing timing limits; reduce contention between rendering measurements and subprocess checks.

- Pause undelivered input after cancellation or a terminal failure that does not qualify for a new activity, requiring explicit continuation in `/session inputs`. Keep unapplied pending-message edits when the original message has already been delivered; the main draft stays intact.

- Preserve internal line breaks, indentation and repeated spaces in command text, including skill requests, templates, inline context edits and compaction instructions. Keep repeated spaces in session paths and approval rules. Expand template placeholders in one pass without reinterpreting the supplied text.

- Preserve the off option when the model catalog declares both a thinking toggle and effort levels. Explicit model settings still take precedence. Request failures without an inline error body now link to recorded response details instead of claiming that no response was received.

- Correct CLI help to describe manual skill invocation as the default and distinguish automatic catalogs in the system prompt from those in a tool definition.

- Cancel `/model list` when its view closes or is replaced. Discard late catalog and capability results without closing a newer menu. Report default-save failure separately from a successful model switch, with `/model default` available for retry. Keep a short failure summary visible after full details on narrow terminals.

- Ask before exiting on Ctrl+C, with Continue selected by default. Cancel returns to the previous view with drafts, unapplied edits and pending approvals intact. Repeated Ctrl+C does not confirm or force shutdown; `/quit` remains a direct shutdown command.

- Keep status-bar exports in the same order as the live screen. Show descriptions for checkbox readings, wrap failure messages and recovery actions on narrow terminals, and label context totals as unmeasured when no API baseline is available. The preview server listens on loopback only.

- Add four status-bar layouts, defaulting to Signal rail. `/settings` previews the highlighted layout with live readings and offers a checkbox menu for visible readings. Selected readings wrap on narrow terminals; model and effort appear below the input. Urgent failures remain visible regardless of the layout.

- Hide monetary estimates by default, including static rates in model pickers. `showCostEstimate` opts in to a labeled token-based estimate in the TUI; one-shot JSON uses `--show-cost-estimate`. If usage or pricing is incomplete, show the reason instead of a partial total. The optional Classic status style keeps the capacity meter on wide terminals.

- Include current tool definitions in fallback context estimates, request records and automatic compaction decisions. Reuse valid provider usage without adding tools twice; invalidate it after model changes, recorded tool changes or new images. Share tool estimates across the status, workbench and `/inspect usage`, and label images, private replay data and provider framing as unmeasured. Keep historical usage for comparison and the event format unchanged.

- Report an interrupted turn as interrupted even when an adapter returns a late completed reply. Keep the received reply in the event log. Pending input cannot be resumed while the turn is stopping, and an input is not unpaused before its first delivery is recorded.

- Run `/compact` through the agent activity cycle. Esc interrupts it, exit waits for it, and input queued during compaction continues afterward. A standalone compaction does not start a normal model request.

- Mark visual token cost as unknown before sending a new image, and show the provider's measured input beside the next-context estimate. If an attempted compaction makes no progress, record its reason and keep the original images and context available for manual editing.

- Format the generated model snapshot as part of `pnpm models:update`, so a normal refresh leaves the repository checks green without a separate manual step.

- Use `deepseek-flash` as the new-install default and list the current Flash and Pro names in the DeepSeek template. Refresh the generated offline model-capability snapshot.

- Remove the outdated `HANDOVER.md`; keep current working rules in `AGENTS.md` and the module map in the internal architecture document.

- Keep separate `grep` and `glob` tools but run both through one cancellable, bundled ripgrep process. Apply the search limits to the whole call, report invalid patterns directly, and remove tool-description rules that forbid shell searches.

- Allow one `fetch` call to raise its response byte budget with `maxBytes`. Keep the 5 MiB default, do not cache stopped downloads, and leave any retry to the agent or user.

- Let `bash` commands finish regardless of output volume. Stream the complete captured output to Recording, keep a bounded 50 KiB tail for the model, and show the byte count and raw-output path. Timeout, interruption and recording-failure handling remain in force.

- Let `fetch` read local and private HTTP(S) addresses under the same tool approval rules as other network-capable tools. Remove its separate `allowPrivate` setting, connection guard, and fixed per-host request quota.

- Read files above 20 MiB by explicit line range without loading the whole file. Keep the default 50 KiB / 2000-line response budget; `maxOutputBytes` raises the byte budget for one read call.

- Review project `.mcp.json` in the TUI before connecting its effective servers. Remember trust by project path and file digest; changed files require review again. One-shot mode stops with a clear message for an untrusted project configuration.

- Share context field rules across menus, commands, comparison and restore. Menu editing enters the editor directly; application rechecks running and read-only state.

- Edit context text and tool descriptions inside the terminal, with explicit Apply and Cancel actions. Preserve the message draft and original history. Remove Ctrl+G, external editor processes and temporary edit files.
- Label where skill catalogs enter requests: system prompt for read loading, tool definition for skill loading, and no catalog for manual invocation. Distinguish catalogs from loaded instructions.

- Default skills to manual invocation. Add optional automatic selection and a shared checkbox range, saved for future session preparation in defaults and presets. `include: "all"` includes future discoveries; arrays keep specific names. Replace `prompt.skills.list` with `mode` and `include`; the old key reports an error. Dedicated skill tools carry the selected catalog without repeating it in the system prompt.

- Keep skill instructions literal and append invocation arguments as a separate request. Skills no longer substitute `$1`, `$@` or `$ARGUMENTS`; prompt templates still do.

- Shorten both READMEs to setup, usage, configuration, sessions and development. Correct outdated defaults and dependency claims.

### Fixed

- Bound masked login input and verification errors to the terminal size, with paged error details. Cancel the actual model-list request on Esc or dialog closure, and reject malformed model-list responses. After verification fails, explicitly save an unverified key with Ctrl+S and choose a configured model. Show when an environment key still takes precedence. Read UTF-8 BOMs in configuration and credentials, and avoid credential excerpts in parsing and login errors.

- Reuse the scrolling list picker in login for providers and models. Keep long selection errors readable through the detail pager and retain the selected model for retry. Size the compact fallback from the actual wrapped footer height so small menus stay inside the terminal.

- Keep all command-palette matches available to arrow-key navigation instead of discarding entries after the first ten. Scroll the visible rows, bound the view to the terminal size, and let PgUp/PgDn read the selected entry's full label and description.

- Settle menu waits when a dialog is closed or replaced. Cancel login verification with Esc and ignore late results after cancellation or closure; keep credential-save and model-switch errors in the dialog for retry. Keep command and palette lookup errors visible without ending the interface.
- Preserve editor key ownership while editing pending messages. Accept bracketed paste and Unicode backspace in palette, login and approval inputs, and recognize supported terminal key encodings. Block Alt+Enter command submission while clipboard reading is pending. Ask before palette actions replace a nonempty draft, defaulting to keeping it.

- Keep full pasted text when saving drafts, switching sessions, attaching images or submitting with Alt+Enter. Folded paste markers remain display-only. Share terminal-sequence cleanup across the main editor, editing panels and single-line settings inputs.

- Stop a turn cleanly when Esc interrupts an in-progress automatic or overflow compaction. Do not record a false no-progress decision, apply a late summary, or dispatch another model request after cancellation.

- Exclude requests that introduce an image from the text-only token-drift check. Later requests still use measured usage as their baseline.

- Label message indexes in the context workbench as positions in the next request. A reply produced after the last request is no longer described as already sent.

- Include the relay configuration example referenced by both READMEs in the installable package.

- Save the resolved setup in one-shot sessions before their first request. Opening those sessions in the TUI now restores the same model, effort and tools without asking users to review missing settings; older sessions still require review.

- Show recorded HTTP request bodies as available in the inspector summary without loading their full text until the wire section opens.

- Compare context size immediately before and after each compaction in `checkup`; later tool results no longer turn a successful reduction into a false failure.

- Do not follow directory symlinks during file searches; a cyclic link no longer turns valid matches into a search error.

- Save the full scanned `glob` match list when more than 500 paths match, and include its Recording path beside the bounded model preview.

- Tell the agent how to recover shortened `read` lines. Avoid suggesting a next-line offset when the displayed line itself is incomplete; point to the saved original text when available.

- Save long redacted MCP protocol messages as Recording attachments, and keep relative references valid when a session is forked. The event inspector shows the current session's full-body path.

- Include the recorded raw-result path when an MCP tool result is shortened for the model. Keep the preview on a Unicode boundary and label an incomplete recording as a prefix.

- Mark byte-limited `fetch` downloads as incomplete and show the captured-prefix path when available. Show the recorded body path when long lines or page results are shortened; clarify that `offset` only pages through downloaded content.

- Keep one-line tool results within the displayed byte budget, preserving complete UTF-8 characters. Remove the unused two-ended truncation policy and its test.

- Make `edit` require a unique exact match instead of silently changing punctuation or whitespace through fuzzy fallback. Preserve untouched mixed line endings, and reject invalid UTF-8 or NUL-containing files before rewriting them.

- Stop telling the agent to continue after the final page of a read or fetch result. Reject offsets beyond the end instead of returning an empty page. Apply the read output budget to directory listings while recording the full listing. Mark built-in grep/glob results incomplete when their file scan reaches its cap, and avoid directory symlink loops.

- Bound failed-session write backlog at 64 MiB before starting more work. Stop the active turn at the limit, mark uncertain tool results, and resume only after saving recovers and the user starts new work. Inputs arriving while a turn is stopping stay paused for manual continuation.

- Keep MCP connections in the pool when cleanup fails, and retry them during session shutdown. Initial setup failures now close the connection pool before exit and report both startup and cleanup errors.

- Stop bash and stdio MCP process trees on cancellation or close where the OS permits it. Report cleanup failure and possible surviving children instead of claiming they stopped. Do not start a bash command when its signal was already aborted.
- Save and release a one-shot session when runtime setup fails.
- Restrict Vitest discovery to `tests/` so acceptance-task files are not mistaken for project tests.

- Show recorded step-limit stops after session restore without a duplicate live notice. Keep retry notices inside their request so they appear before the final error.
- Show request input, measured usage, cache, latency, and stop reason across two lines in narrow inspector windows instead of truncating the outcome.
- Keep later tool results when a dropped earlier call used the same call ID. Context projection now associates each result with its own call instead of removing every matching ID.

- Describe both clipboard content and pasted image paths as a paste while input is being prepared.

- Find a safe compaction boundary without repeatedly copying the history tail. Share session-log release handling across completed switches and abandoned candidates.

- Keep one writer per session, release ownership on session handoff and clean shutdown, and reject active-session pruning. Read-only history remains available.
- Save configuration and credentials under a file lock with atomic replacement. Apply changes to the latest file so separate processes do not overwrite unrelated settings.
- Separate live requests with numbered headings. Keep the last reported cache hit rate visible in narrow terminals, distinguish missing usage from zero hits, and prioritize saving-retry controls.

- Cancel provider retry waits immediately and check cancellation before each attempt. Compose request and turn cancellation with native signals so long turns do not accumulate abort listeners.
- Point authentication, model, context-editing and error-inspection hints to the current command tree.

- Keep child-session inspection read-only and check action availability when executing. Reopening the inspector returns to the main session; child context no longer borrows the parent's tools or prefix comparison.
- Keep selected context actions visible in short terminals and page their full details. Track actions by identity when available options change. Hide retry when no reply exists, distinguish unknown results from manual edits, and explain that edited context is used by the next message.
- Offer context editing for recovered tool calls with unknown results. Preserve their original records and unknown status; stop claiming that edits necessarily reduce cache hits.
- Fork sessions from the active recording so buffered bodies remain available during source saving failures. Reopened forks retain their own events and bodies.
- Inherit the parent's current system prompt when starting child tasks. Apply explicit child-type overrides after inherited history, and preserve child prompts when resuming.
- Recalculate context size after edits or exclusions instead of reusing stale API usage. Resume measured usage after the next response; retain historical usage and costs.
- Build compaction input from the current context before selecting older messages. Honor later edits and exclusions, carry forward previous summaries and recovered tool results, and measure compression against effective content.
- Keep editing shortcuts inside the text panel. Connect Ctrl+V / Alt+V to clipboard text, wait before applying, and discard late results after the panel closes. Preserve drafts on clipboard errors and show a text-only notice for images.
- Parse skill metadata with the `yaml` library, including quoted names and multiline descriptions. Skip invalid skills individually and show their path and error in the session or CLI.

- Apply the selected preservation policy to manual `/compact`, matching automatic compaction. Original history and the retained message tail remain intact.
- Reject summaries that end at an output limit, request tools or are interrupted. Keep the existing context and show the failure instead of applying an incomplete summary.

- Show reported cache hit rates and token-share bars separately from unchanged message prefixes. Mark additions and changed tails in request input, compare recorded tool definitions, and add practical examples to setup details.

- Separate highlighted choices, current values and saved defaults in setup. Keep choice details and selection when returning, label inferred value matches accurately, and clarify that input saving is separate from request recording.

- Keep picker selection and controls visible in long lists. Show full selected values and notes with paged details; session choices share the same component and preserve the draft on return.

- Keep compaction paths and preservation values intact when saving or restoring a setup. History rendering no longer overwrites the selected runtime configuration.

- Require Node.js 22.19 or newer to match the terminal dependency. Build and package preparation now clear old compiled files before compiling.

- Child-agent forks now copy the recorded bodies referenced by inherited events, using the same recording operation as ordinary session forks. Buffered source bytes remain readable during saving failures; failed child copies clean up their candidate files. Existing tests cover independent child history and failure cleanup.
- Separate the provider contract from the Chat Completions adapter, place shared HTTP/retry/SSE helpers with their implementations, and move model settings contracts out of TUI assembly. Session recovery uses the settings registry; UI capture and display order stay in the terminal layer. No new persistent state or compatibility exports.

- Context edit/drop notices now come from recorded events, so live sessions and restored history show the same action and current-context shortcut without duplicate command notices.
- Restored request steps now use their own event positions for summaries and comparisons. Folded tool paths are shortened as plain text, preserving clickable links in full tool rows without emitting broken terminal sequences.

- Cached context messages are now frozen so readers cannot alter later model input. Explicit context edits and compaction still produce new projections while the original history remains intact.

- Draft and queued image handoffs now copy image containers, including restored queues and queue readers. Caller mutations no longer alter pending attachments or later saved input. Existing input and queue regressions cover the isolation.

- Event history now captures independent, frozen JSON snapshots. Recording owns event framing and tail repair through its ordered retry queue, preserving valid file bytes. Inspection derives unfinished capture gaps from recorded gap events.
- Image-only drafts now submit with Alt+Enter and retain Enter priority over selected history steps. Input hints reflect the draft action.

- Resuming a log whose final JSON event is complete but lacks a newline now separates the next append through the existing recording queue. Previously the two events could concatenate and be discarded as a damaged tail on the next load. Read-only inspection leaves the file unchanged.

- Saving failures no longer block model/tool work. Retained records retry automatically; raw-buffer exhaustion leaves explicit permanent gaps. Original response/tool bodies load on expansion and unchanged layouts are reused. Internal recording events no longer crowd the transcript.
- Image paste enters a removable draft attachment, persists with pending input and survives session replay. All three built-in protocols transmit image content. Windows/Linux clipboard adapters and image-file paths are supported; native clipboard and real vision-model acceptance remain separate from local protocol tests.
- Removed environment-dependent skipped coverage: the external search adapter uses deterministic process results while filesystem fallback remains exercised. No skipped or TODO test cases remain.

- Body inspection keeps the selected block's title and expansion state visible while paging. Missing saved input is shown as a recording error alongside the reconstructed view, including plain-text inspection.

- Inspector input and response bodies use per-block disclosure: ↑↓ selects, Enter expands/collapses the selected block, and PgUp/PgDn reads. Saved input, reconstructed input, original tool output, model-facing results, and HTTP attempt states remain distinct. Focus and return-to-draft controls stay visible at 60 and 110 columns.
- Printable `?` no longer intercepts an empty draft; Keyboard shortcuts is searchable in Ctrl+K. Closing overlays uses the terminal's focus restoration. Existing input tests cover draft preservation, paste isolation, and returning to editing. The obsolete trace-reader test is removed; persisted HTTP coverage remains in the end-to-end tests.

- Disk-backed sessions record adapter inputs, HTTP attempts and received bodies, plus original tool output and model-facing results. One ordered writer handles events and session-owned bodies; critical boundaries attempt a flush and streaming flushes periodically. Failed saving continues in memory with visible gaps if the raw buffer fills. Completed attachments are checked for missing or truncated content; unfinished captures remain visible. Forking copies referenced bodies, pruning includes their byte size, and graceful shutdown reports unsaved records.
- The inspector restores recorded input independently of current tools/configuration, separates original output from later model input, and folds raw bodies by default on wide and narrow terminals. Read-only history retains its evidence path. Legacy trace reading and the duplicate runtime raw-stream cache are deleted; `--trace`, `--no-trace`, `defaults.trace` and preset `trace` are removed with explicit migration errors. No new provider dependencies or model constraints.

- Session checkup separates initial and usage-based estimates, validates cache reads against reported input, accepts explicit zero-thinking replies, and states its evidence limits. Custom request bodies participate in prefix checks; HTTP recording coverage matches actual request IDs. Runtime context shows approximate usage/window and the compaction mode. Child token counts identify last input, with log paths available in expanded details; HTML previews handle terminal hyperlinks correctly.

- Bash working directories no longer leak across sessions or child runs. Child dispatch and continuation snapshot the current model and enabled catalog, including extension overrides and MCP tools. Child resources bind to their own logs and are released after execution; nested tasks retain their immediate parent's tool subset. Built-in tool assembly now uses one options object and has no sub-agent wiring.

- Rebuilding the task tool skips existing child-session files when allocating a new sub-agent ID. Explicit child continuation records missing tool outcomes as unknown before the next model request, without automatically rerunning those tools; resumed child labels retain their own ID number.

- Fatal TUI errors retain an exit-only view with the original cause, input-saving retry and manual force exit. All fatal exits return code 70. A failure of the shutdown interface or another uncaught error triggers best-effort input saving and terminal restoration, reports failures without claiming that saving or external cancellation succeeded, and exits. Exit controls stay at the bottom of a dedicated view.

- Cancellation is still delivered when persisting pending-input state or the interrupt event throws; the saving error remains observable. Fatal TUI exits retain error code 70 on the manual-exit path, and the console labels the session-log path without claiming that saving succeeded.

- Repeated Ctrl+C no longer bypasses an in-progress shutdown. `/quit` and Ctrl+C keep a responsive exit view while cancellation and resource cleanup finish; `f` explicitly forces exit after flushing enabled input saving. Missing tool outcomes and the force-exit request are recorded. Saving failures and underlying cleanup errors stay visible, including stalled extension cleanup.

- Tool execution rechecks cancellation after approval and batch waits. Calls that have not started remain unexecuted after Esc, including buffered parallel calls.
- Esc pauses undelivered inputs. A new ordinary prompt leaves paused messages alone; explicit continuation resumes them. Failed log writes retain events in memory with an explicit unsaved status.
- Each model request captures one tool catalog for definitions and execution. MCP tool-list changes reach the next request; an in-flight response keeps the implementation it was offered.
- Session bindings own their logs and artifact directories. Extensions release subscriptions and resources; failed preparation releases candidate resources and preserves the current session and draft.
- Stopping a TUI session now unsubscribes its event renderer, so late events in the old log cannot update the stopped view. Regression coverage extends the existing history-replay scenario.

### Added

- MCP calls now distinguish unknown remote outcomes after timeout, cancellation or transport loss from explicit server errors. The agent receives uncertainty and can check actual state with existing permissions; Esc still stops the turn. Cancelled requests are blocked before dispatch, local HTTP waiting is released on settlement, and unknown outcomes do not count as confirmed repeated failures. `/session recovery` includes reasons and arguments. New sessions with MCP startup events are no longer mislabeled as resumed.
- Restoring a session records missing tool results as unknown without rerunning tools or starting a model request. `/session recovery` shows the original calls and arguments; the next interaction includes an explicit uncertainty notice with normal permissions. Recovery notices have their own event provenance and do not rewrite old request projections.
- Per-session local draft and pending-input snapshots, enabled by default with `saveInputs`. Restores wait for manual continuation; `/session inputs` supports multiline editing, removal and continuing the queue. Saving failures stay visible and prevent switching or exiting until retried or saving is disabled. Empty snapshots and session-prune sidecars are cleaned up.
- TUI session composition: new sessions inherit the current setup, resume uses the target's last setup, and forks use the selected event prefix. `/session` offers alternative sources. Missing historical settings are reviewed with provenance; unavailable components expose details, retry, adjustment and read-only history. Display preferences stay current. Historical prompts stay recorded unless another composition is explicitly selected, in which case regeneration is logged as an edit.
- Healthy unchanged MCP connections can be shared between session bindings. `defaults.mcpReconnect` or `--mcp-reconnect server1,server2` selects servers to reconnect during preparation; MCP inspection shows the connection decision. Extensions are instantiated per session and may return `dispose()` for cleanup.
- Runtime UI: fixed activity and context rows, width-aware input hints, a scrollable shortcut overlay, and complete paged approval details with persistent actions. Esc returns from history before interrupting a turn; inspector shortcuts respect active dialogs. Follow-up hints now correctly say delivery happens after the current turn.
- Test discipline is documented in AGENTS.md and the READMEs. Runtime regressions extend existing interaction scenarios; the unused SplitLine component and its test are removed, and duplicate wrapping coverage is consolidated. The visual suite now captures visible terminal buffers at 60 and 120 columns.

- Agent setup replaces the flat `/settings` table with seven composable sections, model selection, searchable settings, current values, effects, recommendations and explicit timing. `This session` and `Saved defaults` are separate scopes. Inline custom values, full explanations, recommendation restore previews, enabled/disabled tool lists, bounded scrolling and narrow-terminal layouts share the same setting registry. Presets can be saved under new names and reviewed before replacing defaults for future starts. Provider credentials and external extension code are not bundled.
- `scripts/setup-preview.ts` renders 24 real component screens at 120, 80 and 60 columns without a provider connection. Setup tests cover actual next-turn tools, scope separation, restart-only settings, empty prompt sections, live-turn rejection, failed persistence, preset round-trips and long-list navigation.

- `pnpm rehearsal`: the offline half of the real-provider plan. It runs the rounds that need no key against the local fake model over real HTTP and SSE, with real tools, real session files and real rendering, judges each round with the checkup criteria, and renders every screen to `.preview/rehearsal/index.html` for review. Reviewing those screens found three alignment bugs, each now fixed with a regression test: wide characters were padded by code unit so a Chinese preview pushed the token and share columns right; request rows in the events view hung two columns left to read as chapters and knocked every column out of line (the blank line above and the brighter colour are enough); the settings key column was one character too narrow for its longest key. Two lines also said the same thing twice: an assistant reply with only tool calls printed `» » read`, and a request row repeated the word already in its type column.
- `pnpm checkup <session.jsonl>`: after a run against a real provider, this reads the session file offline and puts what the kernel predicted before each request next to what the provider reported back (estimate, measured, gap, predicted cache ceiling, measured hits, latency, retries, where the prefix broke), then runs nine checks: the prefix invariant, whether the log rebuilds the request that was sent, estimate stability per tool set, cache hits against the prediction, compaction actually shrinking the next request, failure recovery, tool error rate, thinking carried back on tool-calling replies, and raw-stream coverage. `--json` for A/B scripts. It never touches credentials and its output carries no key, so a report can be pasted back verbatim. The plan it serves is eight rounds in the internal architecture document.
- Context workbench (Ctrl+E) replaces the composition table: one column is the next request in the order the model receives it (system prompt, tool definitions, every message, the compaction summary with its covered messages folded under it, dropped messages faint in place), each row with its tokens and a share bar, a line where the last request's cached prefix ends (it moves up and turns gold after an edit, naming the change), and a preview pane for the selected row. Enter on a message opens the numbered action menu; on the system row it lists the prompt sections and flips one for the session as an edit of event #0; on the tools row it opens `/tools`; on the summary it opens the compaction comparison. With a step selected in the ledger, Ctrl+E opens at that step; a second Ctrl+E closes. The status line's context bar is two-toned: faint for the cached prefix, gold for what is new.
- Event view rewritten: one readable line per event, the right column says what the model sees of it now, requests are chapters with Ctrl+↑↓ between them, `1`–`5` filter (all, conversation, kernel, changes, extensions), and the detail has three pages (view, json, projection).
- `/settings`: every switch on one screen in six groups, with current value, one-line meaning and source (`config`, `preset`, `flag`, `built-in`); Enter changes it (booleans flip, choices open a numbered list, numbers offer common values and "type a value"), the change applies at once where it can and is written to `defaults` in the config. Typed form `/settings key value`; Ctrl+K lists every switch. The switches are one table (`src/settings.ts`) that also generates the config template's `defaults`; a test checks the command-line parser accepts every key.
- Facts the model cannot compute are attached to the event that produced them, never to a status bar: a tool result says when the same call with the same arguments failed before in this session, and when the call took at least 30 s and more than five times this session's median for that tool (`facts` in the config switches each one); a date change is appended as one user message before the next request. The bash working directory persists across calls and the result says `[cwd is now …]` when it changed.
- `plan` tool: the model writes its own plan (steps with pending / in_progress / done / cancelled); the newest call replaces the previous one and the transcript shows it as a checklist. An open plan is restored after compaction. Optional stale-plan reminders append it after `planReminder` steps without an update, with a `decision` event; `planReminder: 0` disables this counter and is the default. `plan: false` in the config removes the tool entirely (its definition costs 170 to 250 tokens per request depending on the description level).
- Model capability data (context window, output limit, effort levels, price) now comes from the models.dev registry by default: a snapshot ships in the package (`pnpm models:update` refreshes it), a cached copy refreshes daily, and the config only holds overrides. Order: model entry in config, then models.dev, then provider-level config, then an assumed 64k. The header shows the window and its source (`1M ctx (models.dev)`, red `assumed`), the request card's limit line carries the source, `/models` and the login dialog show the effective values per row. The template no longer pre-fills windows or prices.
- Models the server lists but the config does not know are now selectable in the login dialog and `/models`: their context window, output limit, effort levels and price come from the models.dev registry (cached a day in `~/.clari/models.dev.json`), else are copied from the most similar configured model, else assumed at 64k; the row says which, and choosing one writes it into the config. Configured models whose window disagrees with the registry get a note.
- The start screen is one line; the login dialog has no intro sentence and no duplicate error line; the thesis moved to the top of `/help`.
- Alt-screen viewport by default: fixed header and status line, own scrolling, mouse wheel, select-to-copy, Ctrl+Shift+F search, Ctrl+Up/Down jumps between requests (`screen: main` keeps the terminal scrollback; `--screen`).
- Ledger: every request is a step; the newest `foldSteps` (3) stay open, older ones fold to one ledger line (stop reason, calls, tokens, cache hit rate, first line of the reply or the first call). PgUp/PgDn move a step cursor and scroll that step to the top, Enter unfolds or folds it, Esc releases; `foldSteps: 0` never folds.
- Ctrl+K command palette: fuzzy search over commands, configured models, provider logins, skills and templates.
- Desktop notification (OSC 9/777 and bell) when a turn ends or approval is needed while the terminal is unfocused (`notify: unfocused | always | off`); the terminal title follows the state.
- `/copy` copies the last reply, `/copy N` its Nth code block (OSC 52). Shift+Enter inserts a newline.
- File paths in tool calls are OSC 8 `file://` links; clicking them in the alt screen opens the file.
- The seal in the header breathes while the model works; the status line shows a context pulse (last ten requests as a tiny bar chart).
- Streaming coalesced to 30 frames per second.

### Changed

- The stale-plan reminder defaults to `planReminder: 0`; explicit existing values and open-plan recovery after compaction are preserved. The model name now joins the setting registry. Settings no longer report failed strategy changes as successful saves; failed configuration writes leave the in-memory configuration unchanged. The direct `/settings key value` command still applies and saves, with partial save failures reported explicitly.

- `AGENTS.md` (working rules for people and agents) and `HANDOVER.md` (state, module map, invariants, open work, traps) added at the repository root. Three duplicated test cases removed (help output, preset precedence, step-boundary steering) and stale test titles updated.
- Thirty-nine slash commands became fourteen, and a command with choices opens a numbered list instead of expecting a typed sub-command: `/inspect` (requests, events, context, usage, compactions, edits, prompt, tools, slots, skills, mcp, fields, sessions, raw), `/set` (approve, compaction, trigger, preservation, execution, steering, effort, toolprompts: pick the slot, then the value; the current value is on the row), `/edit` (context panel, retry, list), `/model` (the last row asks the provider), `/login`, `/tools` (Enter flips a tool on or off for the session; `tools.disable` in the config switches some off at start), `/session` (new, fork, resume, list), `/memory` (show, forget one, clear with a confirmation), `/compact`, `/copy` (picks a code block when there are any), `/stop`, `/quit`, `/help` (grouped, one screen). Typed forms such as `/set approve ask` still work for scripts. `/key` is gone: keys are entered only in the login dialog. Unknown commands point to `/help` and Ctrl+K.
- The transcript prints only the conversation and the tools. The Request and Response cards are gone from the stream: no label column, no `changed` / `params` / `messages` / `limit` rows, no usage or cost on the reply, no `opaque`, `extras` or `raw` rows (all of it stays in the inspector and the context panel). Lines start in a two-column sign column: `›` you, `»` call, `└ ✓` result, `·` thinking and notes, `≡` a folded step. A note appears only when the context changed in a way the stream would otherwise hide: `✎ N edited (#…)`, `≈ compacted`, `≈ prefix recomputed from #N`, `≈ cache 31% … expected ≤…` when the hit rate is under half of the prediction, `≈ summary request`, `≈ overflow retry`, and `? context window assumed` on the first request. Result visibility is per tool (`results` in the config): `read`, `edit`, `write`, `glob`, `grep` report the line count only, `bash` shows the last `foldLines` lines, other tools the first `foldLines`; errors always show their body. Thinking is one faint line with `(N lines · Ctrl+T)`. Prose wraps at 96 columns at most; tool output and diffs never wrap, long lines are cut with `…`. The status line shows the session cost as `≈$0.0044` (two significant digits: it is measured tokens times list price, not a bill); per-step cost left the ledger lines, which now carry the cache hit rate instead. The OSC 133 prompt mark sits on the user message, so Ctrl+Up/Down jump between prompts.
- Palette and hierarchy after a design review. Morandi palette derived in OKLCH (rules in `cli/theme.ts`): ink scale with equal lightness steps (faint text now 4.6:1), two accents only, ochre red `#c87a70` for tool actions and errors, oat gold `#c7ad82` for the brand and for what changed; green is only the diff-add foreground and ✓ is ink-coloured. One glyph family: `›` you, `»` call, `└` result, `≈` compaction, `·` note, `▸` cursor, `┆` guide, `▪` seal in the header. Markdown headings and inline code are ink (code on a band), links underline only; the context bar is a thin faint line that turns red past 70%; picker and inspector titles, cursors and section names are ink.
- Screen redesign against the conventions shared by opencode, Codex CLI, pi, gemini-cli and Claude Code. Wrapped lines keep a hanging indent (label column, guide line, marker). Tool results start folded to 5 lines (`fold`, `foldLines` in config; `--fold`; Ctrl+O toggles), the first body line carries `└`, the tail says `… +N lines · Ctrl+O`. Approval prompts are a numbered vertical list (Allow once / Allow for this session / Deny with a reason / Deny) driven by `↑↓`, `1`–`4`, the letters or Enter; Esc denies. Pickers are numbered and the selected row is bold. The working line shows elapsed seconds and `Esc to interrupt`. The status line is split: state and context bar on the left, session totals and `/help` on the right; the second header line is gone. Card titles drop to the secondary colour so gold marks only what changed; `⚙` is red like every tool mark; the `reply` label sits on the reply's first line. User messages sit on a full-width band; edit/write diffs get dark green and dark red backgrounds.
- The TUI starts without any API key. A login dialog opens on first start and via `/login`: pick the provider, paste the key (masked), it is checked against the provider's model list, saved to `~/.clari/credentials.json` (mode 0600), then pick a model (`d` also makes it the default). `/model` without arguments and `/models` are list pickers. Key lookup order: env var, credentials file, config `apiKey`. `clari once` still exits when no key is found.
- Visual suite (`scripts/visual-suite.ts`) renders six scenarios to HTML; fixes found by it: the step-limit reason is English, a finished sub-agent view no longer counts a resumed run, the status bar usage follows the compaction-aware estimate after a manual `/compact`.
- Compaction trigger is an option: `threshold` (default), `manual` (only on `/compact`), `remind` (status-bar hint past the threshold); reserve tokens configurable. `defaults.compactionTrigger`, `defaults.compactionReserve`, `--compaction-trigger`, `--compaction-reserve`, `/compaction threshold|manual|remind`.
- Internal refactor: TUI, inspector and bootstrap split into single-purpose modules; session replay is near-linear (9000 events 48 s to 3.7 s); one token estimate; coverage 83% to 90%.
- Architecture document rewritten around reading the code; decision numbers removed from code comments.
- Fixed text the model reads is English throughout: unknown tool, truncated response, interrupted call, cleared tool result placeholder and compaction summary header.
- Sub-agents: child tool calls go through the parent's approval (`subagents.approval`: `inherit` by default, `allow`, or `{ deny }` to tighten); approval prompts name the asking sub-agent. Optional step limit (`subagents.maxSteps`, per type), resume with `task(resume: "sub-N")`, type registry (`subagents.types`: description, system, tools, model, scope, maxSteps), nesting depth (`subagents.depth`). Child view header shows id, type, resumed and a four-state status. Task descriptions, scope notes, result labels and errors are English.
- Tool descriptions are one source per tool in three parts (core, guidance, rules) composed by level: `brief`, `explain` (default), `rules`. Replaces the `guided` / `terse` / `strict` tables; the old names are rejected at startup.

## [0.1.0] - 2026-09-04

First installable release: `npx github:hirovel/clari`, `clari`, `clari once`, `clari replay`, `clari sessions`.

### Kernel

- Append-only event log as the only state; messages, screen, context statistics and compaction views are projections of it.
- Providers for OpenAI chat completions, OpenAI Responses and Anthropic Messages behind one interface; shared SSE reader with stall timeout; provider metadata kept verbatim in `extras`.
- Strategy slots with runtime switching: termination, steering, approval, execution, compaction, preservation, assemble. Every switch is a `session/slot` event.
- Compaction: LLM summary, clear old tool results, or both in a pipeline; external strategy modules; per-message provenance and omissions in `composeContext`.
- Context editing as events: `context/edit` and `context/drop`; originals stay in the log; edit consequences (recomputed messages, dropped thinking blocks, cache estimate) shown on the request card.
- Sub-agents as separate event logs; parent chooses the context scope.
- Approval policy: `all` by default, `policy` with allow/deny rules and mandatory prompt outside the working directory, `ask` for every call; denials carry a reason back to the model.
- Log recovery: a half-written last line is dropped and recorded as `session/recovered`.
- One `ext/event` type for optional modules; the kernel has no MCP-specific code.

### Tools

- read (files and directories), write, edit (exact match, whitespace and quote tolerant retry, `replaceAll`), bash (timeout, output cap, spill to temp file), grep (ripgrep first, JS fallback), glob, fetch (zero-dependency HTML to markdown, private-network refusal, size and time limits, cross-host redirects reported, GitHub raw rewrite, cache, rate limit), task (sub-agents), remember (optional cross-session memory), skill.
- Tool descriptions in three selectable styles (`guided`, `terse`, `strict`), editable per tool, saved to config.
- MCP client, hand-written: stdio and Streamable HTTP, 2026-07-28 stateless protocol and legacy handshake, tools named `mcp__server__tool`, every JSON-RPC exchange logged.

### Interface

- English TUI on a label gutter: one Request card per request (what changed, parameters, system sections, tools, every message with event number and token count) and one Response card (stop reason, timing, cost, cache hit, reply, thinking, calls, results, raw).
- Context panel (Ctrl+E) with an action menu per message: view, edit, compare, restore, drop, rewind, retry, fork.
- Request inspector (Ctrl+R): summary, decisions, sent messages, tool definitions, wire JSON, received stream, written events; event view; compaction comparison; composition view.
- Commands for every slot, `/tools`, `/toolprompts`, `/mcp`, `/sessions`, `/skills`, `/memory`, `/models`, `/fields`, `/raw N`, `/fork`.
- Prompt templates, skills (`SKILL.md` from four locations), `@path` attachments, cost and cache display, error cards with classification and next step.

### Configuration

- One file, `~/.clari/config.json`: providers with per-model capability data, `defaults` for every option, named `presets`, `approval`, `toolPrompts`, `fetch`, `mcp`, `sessionsDir`. Resolution order: command line, then preset, then `defaults`, then built-in.
- Keys from the config file, from the environment variable named in `apiKeyEnv`, or via `/key` in the UI; never logged.

### Sessions

- Files under `./sessions/` (or `sessionsDir`); `--continue`, `--resume`, `/fork`; `clari sessions` lists them, `clari sessions prune --older-than 30d | --keep N` deletes with sidecar trace and MCP folders, only with `--yes`.
