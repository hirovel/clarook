# Changelog

All notable changes to Clarook. The format follows Keep a Changelog; versions follow semver.
Design decisions behind each entry are recorded, with reasons and alternatives, in the internal architecture document.

## [Unreleased]

### Added

- Double Esc on the empty input opens the session tree. `doubleEscape: none` turns it off.
- `/inspect timeline` zooms: ↑↓ select a row, `+` zooms in around it, `-` zooms out.
- A user theme file is read again when you save it.
- Extensions can call `ctx.session.getToolInfo(name)` to read a tool's description, exposure and the hints its MCP server declares (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`).
- Models from the catalogue also appear in Ctrl+P, in the model choices of `/settings` and in RPC `get_available_models`. RPC `set_model` and an extension's `setModel` accept them, and `--model` finds them by part of a name when no configured model matches.
- `modelCycle` lists the models to rotate through, with `*` and `?` wildcards and an optional effort suffix. The new key actions `app.model.cycleForward` and `app.model.cycleBackward` have no default key.
- Two more `dialect` values for OpenAI-compatible endpoints: `chat-template` and `baseten`. `chatTemplateArgs` describes the arguments for the server's chat template.
- `/settings` shows and edits `extensions`, `systemPromptFile` and `appendSystemPromptFile`.
- `/loop INTERVAL` accepts a prompt template or a skill as its prompt and expands it again for each run. Commands and skills marked `disable-model-invocation` are refused.
- `--worktree` copies ignored files listed in `.worktreeinclude` (`.gitignore` syntax) into a new worktree.
- `/model` also lists models from the models.dev catalogue for DeepSeek, Anthropic and OpenAI when the provider has an API key and uses its official address. They are marked `from the catalogue`, and only models that support tools and are not deprecated appear.
- When the built-in default provider, DeepSeek, has no API key and you have not chosen another default model, Clarook starts with the first provider that has a key and says so in one line. Nothing is written to the configuration.
- `clarook mcp add`, `clarook mcp remove` and `clarook mcp list` manage MCP servers from the shell. `list` connects to every server and exits with 1 if one fails.
- TypeScript extensions can import `Type` from `@sinclair/typebox` without installing it, and `defineTool` from `clarook`. `defineTool` types the arguments from the schema, and `execute` may return a string.
- The package contains example extensions (a tool, a command, a status text, an approval hook) and an SDK script in `examples/`. The manual has a complete tool example.
- The manual has a Podman recipe that shows the agent only the project folder.
- Session files record which Clarook version sent each request, for example `0.2.0+20261225093000.b4890e4` (version, commit time in UTC, commit). `/inspect events` shows it in the detail of a request. It is not sent to the model.
- After a crash or a lost terminal, the next start of the interface says once why the last run ended, for example `Clarook exited on … because its terminal went away (SIGHUP). Resume that session with: clarook --resume …`. The last five such exits are kept in `crashes.json` in the Clarook home folder with the time, the kind, the first line of the error, the session file and the version; nothing else is stored, the parts of the error that look like a key or a token are masked, and entries older than seven days are not shown. `clarook once` and RPC neither record nor show them.
- A key in the configuration that Clarook does not know is reported at start in one line per file, with the nearest known key when one is close: `Unknown key in …/config.json: defualt (did you mean default?) · ignored`. The start is not blocked. A trusted project's `.clarook/settings.json` is checked the same way. `clarook once` and RPC print the line to stderr. Maps whose keys you name yourself, and the `mcp` and `packages` blocks, are not checked.
- SDK: `createDefaultSessionHost(options)` opens a session from your configuration and stored credentials with the built-in tools on `cwd`, and `createBuiltinTools(cwd, options)` returns the built-in tools for a host that brings its own provider. Project resources follow the same rule as `clarook once` without `--trust`; extensions, packages, MCP, code mode and the sub-agent tool are not loaded. See the SDK page of the manual.
- `--disable-tools a,b` leaves built-in tools out of one run; it is the command-line form of the `tools.disable` setting, and `--disable-tools none` clears a configured list.
- `--resume` also accepts the session ID shown in the interface, the inspector and RPC, in full or as a unique prefix, when no file name matches.
- `/inspect timeline` ends a turn's top line with `interrupted` when you stopped the turn.
- `/inspect timeline` shows where the time of one turn went, one row per activity on a time axis scaled to the turn: model requests (split into waiting for the first output and streaming when the log has that time), tools (parallel ones overlap), retry waits, compactions, side questions, child sessions, and `prepare` for gaps the log does not account for. Each request row ends with its duration and cost; the top line sums up the turn, for example `412.0s · model 61% · tools 33% · retry 4% · ≈$0.081`. `[` and `]` move between turns; Tab reaches the page in the inspector after Compactions. The HTML export has the same chart, folded, under each turn. Nothing is sent to the model and there is no setting. New replies record `firstMs`, the time to the first output, next to `latencyMs`; it never enters a request.

- `/review` asks an independent reviewer to find defects in the working tree's changes against `HEAD` (staged, unstaged and untracked); `/review base REF` reviews everything since the merge base of `REF` and `HEAD`; other text is a focus note for the reviewer. The reviewer is a fresh `review` child session with the same tools, model (`reviewModel` or the session's) and `maxCost` accounting as the review when a turn finishes; its step limit is that of a sub-agent (`subagents.maxSteps`, otherwise `maxSteps`, otherwise none). It gets one message with the request, your note, the `REVIEW.md` files at the root and above each changed file read from the base commit (so a change cannot rewrite its own rules), the file list, the patch and the untracked files' text, within 200,000 characters; files that do not fit are listed with their size for it to read. It is asked to report only defects with a failing scenario, confirmed by reading or running code, as JSON. The result is a card with counts by severity and one row per finding, and the findings enter the conversation as one automated message that does not start a turn. It runs only when the session is idle, only with git under the rules of the `/diff` working tree page, refuses at `maxCost` before running git, says so on an empty diff, and Esc stops it, also while git is still reading. A built-in `/review` now shadows a prompt template or skill named `review` in the terminal UI, and an extension command named `review` reports a conflict. Terminal UI only.
- `/review` takes a path scope after a standalone `--`: `/review base main fix auth -- src lib/token.ts` reviews only the changes under `src` and `lib/token.ts`, tracked and untracked. Paths are relative to the session's working directory, a folder covers everything under it, quotes keep a path with spaces together, and names are matched literally (`*.ts` is a file name, not a pattern). A path outside the repository is refused in one line before git starts. The reviewer is told the scope and that changes outside it may exist; the card title reads `Code review of src, lib/token.ts · …` and the automated message names the scope. Without `--` the reviewer's message is unchanged.
- When the `/review` reviewer stops at its step limit, it gets one more request in the same context: tools stay declared but do not run, and it is asked for the findings it has already confirmed and for what it did not get to. If the reply parses, the card reads `Code review · partial (step limit 40 reached) · 2 findings: 1 high, 1 low` and the automated message says the review is incomplete. An unparseable reply, Esc, or a `maxCost` already reached leaves a failure that still names the step limit; a reviewer stopped by `maxCost` gets no extra request. The review when a turn finishes is unchanged.

- `/inspect usage` ends with **Declared, never called**: each tool definition (built-in, extension or MCP) and each skill catalogue line that went out with a request of the main session but was never called or loaded, sorted by estimated tokens summed over the requests that carried it. Each row gives the request count, the split into cached and fresh tokens by each request's reported cache reads, an estimated cost when the price is known, and the setting that removes it (`tools.disable`, `plan`, `searchTools`, `subagent`, `powershell`, `prompt.memory`, `mcp.servers.<server>.toolExposure` or `prompt.skills.include`). Up to eight rows, then `+N more`. A tool loaded by tool search counts only for the requests that carried it. It reads the session log; nothing is sent.
- Cold prompt cache, shown twice. Before a request: when the model declares a cache lifetime with `promptCache`, the lifetime has passed since the last request, cache warming is not keeping it alive, and the next request would re-read at least 20,000 tokens or $0.10, a line above the input says `Cache likely expired · next request re-reads ~N tokens ≈ $X`; it goes away when you send and never counts down. After a request: when a request kept the previous messages as its prefix but reported far fewer cache reads than the previous input, a line under it says `Cache miss · re-read ~N tokens ≈ $X · idle 12m`, and replaces the older `cache hit N%` line for that request. No line after a compaction, a context edit, a model switch or a change of tools, or without usage. Both are worked out from the log, so a reopened session shows the same; nothing is sent and nothing is recorded.
- `--worktree [NAME]` runs the session, in the interface or with `clarook once`, in a new git worktree of the trusted repository: `.clarook/worktrees/NAME` on a new branch `worktree-NAME` from the current `HEAD`, created with hooks and fsmonitor off, with a `.gitignore` of `*` in `.clarook/worktrees` so the main checkout's status stays unchanged. Without a name it is like `wt-1216-1730`; an existing worktree of that name is reused. A start in a subfolder continues in the same subfolder of the worktree. It refuses with one line and starts no git process when the repository root is not trusted for the run, when started inside a linked worktree or submodule, or for an invalid name. For the run, folders in the worktree take the trust decision of the same folders in the main checkout. The header shows `worktree NAME · worktree-NAME` and the first note says where it is and what it came from. On exit it is removed with its branch when it is still on that branch, has no changed, untracked or ignored files and no commit, on the branch or in the worktree's or branch's reflog (detached HEAD, `reset`), that no other branch holds; otherwise it is kept and the exit line gives its path, its branch and the commands to merge or remove it. `/diff` and `/review` also work in linked worktrees whose `.git` file leads, through `commondir` and `gitdir`, to a trusted main checkout.
- `/loop INTERVAL PROMPT` runs a plain-text prompt now and then once every INTERVAL (`s`, `m` or `h`, 60 seconds to 24 hours), as a full turn with the message `[Loop #1 · every 5m] PROMPT`, which the model receives as a user message; the transcript shows it as an automated loop line, and it does not count as your next message for resuming a paused goal or paused loops. A run never enters a running turn: a run that comes due while the session is busy, or after Esc, is owed and starts once the session is idle again (after your next message when paused), one owed run per loop however many were missed, lowest number first; a goal's check and next round go first. A loop stops when a turn it started fails, is refused (for example at `maxCost`) or hits the step or cost limit, and with `/loop stop N` or `/loop stop`; Esc only pauses it. `/loop` lists the loops with their next run, runs, requests, tokens and estimated cost. The transcript shows a line for each start, run and stop; the status bar shows the next run while a loop exists; `/pipeline` shows the loops in the Input box. Loops live in the session view: switching, reloading, quitting or moving in the session tree ends them, and reopening the session starts nothing and says so in one line. Interactive interface only.
- `/goal CONDITION` sets a goal and starts a turn with the condition as your message; during a running turn the condition is delivered like a typed message and that turn is the first round. Each time a turn ends naturally while the goal is active, one check request with the same prefix as the next ordinary request asks the session's model, from the conversation only, whether the condition holds. When it holds, or the model says it cannot, the goal ends; otherwise an automated message with the reason, put on one line and cut to 500 characters, starts the next round. The goal pauses, without retrying, after three rounds in a row without a successful tool call, on an unreadable or tool-calling check reply, when the check fails or is refused, and when a turn is stopped by Esc, a limit or an error; your next message resumes it. No check is sent while background sub-agents run or while their reports are held after Esc, a check in flight is dropped when you start a turn, and with `review` on the check runs only after the turn ends. The transcript shows a line for the goal, each check, each pause and the end; the status bar shows the goal while one exists; `/pipeline` shows it in the Loop box; the inspector marks each check `goal check`; `/goal` shows the condition, state, rounds, the latest reason and what the checks cost, and `/goal clear` ends it. Checks count toward `maxCost`. Moving in the session tree ends a goal. Reopening a session whose goal had not ended brings it back paused without sending anything; your next message resumes it, and rounds and check costs count from zero. Interactive interface only.
- `/btw QUESTION` asks a side question about the conversation. The request carries the same system prompt, tool definitions and messages as the next ordinary request, plus the question, so it reads the shared beginning from a warm cache; tool calls in the answer are not run. The answer opens in an overlay with its tokens, cache hit and estimated cost; `/btw` alone reopens the latest one, also after a resume. Nothing is added to the conversation and the next request is unchanged. The request is listed as `side` in the inspector, counts toward the session cost and `maxCost`, and is refused before sending at the cap. It works while a turn is running; a failure or retry of the side request is shown only on its own inspector row and does not mark the running step as failed. Switching or reloading the session, or quitting, cancels a side question that has not answered yet.
- `review` (`--review off|changes`, default `off`) adds an independent review when a turn that wrote or edited files ends naturally. A fresh reviewer gets your request, the messages you sent during the turn and a diff of each file changed in the turn, with only `read` and the session's shell tools; it lists the requirements, checks them by running code and returns a verdict. Its tools follow `tools.disable` and extension replacements like the main session's; without a shell tool it verifies by reading. When the reviewer quotes a draft verdict before its final one, the last verdict counts. When it objects, its feedback is added as one user message and the turn continues; the next end of that turn is not reviewed. Messages sent while the reviewer works are delivered when it finishes. A review that cannot finish sends nothing to the model, and a turn that ends on its last allowed step is not reviewed. When the reviewer's own spending reaches `maxCost`, its objection is shown as not sent and the turn ends. `reviewModel` (`--review-model PROVIDER/MODEL`) picks another model for the reviewer; unset uses the current model. A virtual `reviewModel` is priced by the model it routes to. The conversation shows a `Review` card with one row per requirement, the reviewer runs as a `review` child session, and `/pipeline` lists the choice in the Loop stage with a `review N✓ M✗` reading. In a plain-text one-shot run the verdict is one stderr line, such as `[review: passed]`, on a line of its own. Each reviewed turn costs one reviewer session, plus the follow-up when it objects; reviewer requests count toward `maxCost`.
- `write` refuses to overwrite a file that changed on disk after the model last read or wrote it, and says to read it again. The change may be yours, made in an editor while the agent worked, or a shell command's. The record of what the model saw lives in the running process, so it starts empty after a resume. A file read through a symlinked directory and then deleted is refused too. Files the model has not read are written as before, and `edit` is unchanged: it already requires its text to match the current file.
- `maxCost` (`--max-cost USD`) caps the estimated cost of the session, including spend before a resume and sub-agent sessions run since the session was opened. The status bar still shows the main session only, so the cap can stop a turn before the status bar reaches it. The built-in termination stops the turn after the step that reaches it, with `cost limit $0.50 reached (estimated $0.52)`; a new turn at or over the cap, or a cap on a model without a price, is refused before any request. The refused message stays in the conversation and the error says it is sent together with your next one. Idle cache warming stops at the cap, and a provider that answers without reporting usage stops the turn after its first step instead of running uncapped. A request that failed or was interrupted counts as zero, so a failed first request does not block the session. Unset by default; setting it selects the built-in termination like `maxSteps`.
- `/diff` shows the files that `write` and `edit` changed this session, each with `+added −removed` and a diff from before the session to now, with the totals on top. This default page reads the saved file history only: no git process, nothing sent to the model. Tab opens a second page, **Working tree**: Staged, Unstaged and Untracked files from git, each marked `this session` or `outside this session`, with the session page's limits (binary files and patches over 50 KiB show only their name; untracked files are read by Clarook, 2 MiB per page). Git runs only on that page, only when the repository root itself is trusted for the run, and only when its `.git` is a real folder or a linked worktree whose main checkout is trusted (submodule checkouts are refused); otherwise one line says why and no process starts. In a trusted project git keeps the repository's filters and runs without its fsmonitor, hooks, pager, external diff tools and text converters, with 30 seconds and 8 MiB of output per command; leaving the page or closing `/diff` stops git. A type change (such as a file replaced by a symbolic link) shows as one file with both sides, and a file with merge conflicts shows its combined diff. The session page stays the default and never starts git.
- `/pipeline` draws the session as eight stages in execution order (Input, Instructions, then the loop of Context, Compaction, Request, Model, Tools and Loop), with the current choice and a live reading in each box. Enter on a stage lists its alternatives and applies one through the same settings as `/settings`; `[Parameters…]` opens `/settings` at the stage's parameters. The Agent setup home screen opens it under **Pipeline view**.
- Several extensions can supply the same slot (`approve`, `termination`, `steering`, `execution`, `assemble`, `beforeToolCall`, `afterToolCall`). All providers are now kept and listed in `/pipeline` and `/inspect slots`; the new `parts` setting (`--part slot=name`) picks one, or `builtin`, per slot, and **Clear this choice** in a stage removes the pick. A slot left unset is provided by the last loaded extension. The `steering` and `execution` settings configure the built-in part only: they no longer replace an extension part at startup, and `/set steering` or `/set execution` points to `/pipeline` while a part holds the slot, so a resumed session keeps the implementation it had. `maxSteps` still selects the built-in termination. `parts` is read from your own config, a preset or the command line; a project's `.clarook/settings.json` cannot set it. If a chosen part is not loaded, sending fails before any request and names the slot and part.
- `projectTrust` (`ask`, `always` or `never`; `--project-trust`) decides whether a folder's `.clarook` extensions, packages, `SYSTEM.md`, `APPEND_SYSTEM.md`, `settings.json`, themes and `.mcp.json` servers load when you have not trusted it before. `--trust` and `--no-trust` decide for one run and override both the remembered trust and the setting; nothing is saved. `--trust` covers the folder you start in; a folder you switch to during the run is decided on its own. A project's own `settings.json` cannot set `projectTrust`. Values from a trusted project's `settings.json` are not saved with the session, so resuming without trust uses your own settings.
- `afterEdit` (`--after-edit COMMAND`) runs a command of yours after each successful `write` or `edit`, such as a type check or a linter; `{file}` is the changed file. A passing run leaves the tool result unchanged. A failing run keeps the change and appends the start of the command's output to the tool result, so the model can fix it on the next step.
- The status bar shows the estimated session cost (`cost ≈$0.012`) when the model has a price and every request reported usage; the `cost` reading is on by default under `statusWidgets`. Leaving the interface prints one line with requests, input and output tokens and the estimate. `showCostEstimate` now only adds the details to `/inspect usage` and JSON summaries.
- `-c` and `-r` are short for `--continue` and `--resume`. `--resume` without a file opens the resume list in the interface (outside it, a file is still required), and `--name NAME` names the session at start.
- Text on the command line becomes the first message in the interface too: `clarook "explain this repository"`, `clarook -c "run the tests again"`. If preparing the resumed session fails or is cancelled, the text stays in the input as a draft and `--name` is not applied.
- `--model provider/model:high` sets the effort level with the model. Only `off`, `low`, `medium`, `high`, `xhigh` and `max` are taken as a suffix, so `qwen3:8b` stays a model name; an explicit `--effort` wins.
- `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` (also lowercase) apply to the requests Clarook makes in the interface, `once`, `rpc` and the `update`, `packages`, `mcp`, `llama` and `themes` commands. Credentials in the proxy URL are never printed.
- Code blocks in replies are colored by language with the theme's roles; blocks without a known language keep one color.
- Built-in commands complete their arguments: `/model`, `/login`, `/session`, `/inspect`, and `/set` with the setting name and then its value.
- New default keys: Ctrl+L opens the model picker, Alt+T cycles the effort level, Ctrl+X copies the last reply, Alt+Up (Alt+Q on Windows and in WSL) brings queued and paused messages back into the input, and Alt+R in the resume list renames the selected session.
- After a session is opened or resumed, Up in the input recalls the messages and `!` commands you sent in it.
- Prompt templates take `${1:-default}`, `${@:-default}`, `${@:N}` and `${@:N:L}`: `Focus on ${1:-correctness}.` expands to `Focus on correctness.` without arguments. `argument-hint` in the frontmatter is read, `/resources` no longer lists it as ignored for Claude Code commands, and slash completion shows it before the description, for templates and for skills that declare it.
- Project skills are also read from `.clarook/skills`. In every skills directory, folders without `SKILL.md` are searched further down, so `skills/group/review/SKILL.md` is found; hidden folders and `node_modules` are skipped.
- Instruction files named `AGENTS.MD` or `CLAUDE.MD` are read, and a byte-order mark at the start of an instruction file is dropped.
- `read` and `edit` find a macOS file name that differs from the typed path by a narrow no-break space before AM or PM, decomposed accents or a curly apostrophe, and name the file on disk in the result.
- In codemode scripts, a tool name that differs from exactly one tool only in case or punctuation calls that tool: `tools.Bash` calls `bash`.
- Chat Completions thinking is also read from `delta.reasoning` and `delta.reasoning_text`, and from the provider's `reasoningField` when reading as well as when sending.
- `dialect` takes three more values for OpenAI-compatible providers, so the effort level reaches more endpoints without `extraBody`: `openrouter` sends `reasoning.effort` (`none` for `off`), `qwen` sends `chat_template_kwargs.enable_thinking` with `preserve_thinking: true` for Qwen chat templates on vLLM and SGLang, and `zai` sends `thinking.type` with `clear_thinking: false`.
- `/login` → **Remove a saved key…** deletes one provider's key from the credentials file after you confirm. Only providers whose key comes from that file are listed; a key in an environment variable or the config stays in effect.
- TypeScript extensions (`.ts`, `.mts`, `.cts`) are compiled when they load: enums, namespaces, parameter properties and relative imports without an extension or written as `.js` work, and a `.ts` entry of a package installed from npm loads. They can import `clarook` and its exported paths by name and get the running copy. A TypeScript compaction strategy module (`--compaction ./strategy.ts`) loads the same way. The first TypeScript extension in a run takes about 140 ms to load the compiler. After `/reload`, a `.js` or `.mjs` helper imported by a TypeScript extension keeps its first version until restart.
- `read` sends images larger than 2000×2000 pixels or 4.5 MB of base64 scaled down and re-encoded, converts BMP to PNG, and adds one line to the result with the original and new size, the format and bytes sent and the factor that maps coordinates back. An image that needs this but cannot be decoded, or whose header declares more than 50 megapixels, is reported in one line and not sent. Images within the limits are sent byte for byte as before. Images attached with `@file`, a pasted path or the clipboard go through the same step; for an `@file` image the line is added to the message, for a pasted image it is shown in the transcript. Scaling a very large image takes a few seconds, during which the interface does not respond.
- The manual has a terminal setup section (keys that need modified-key reporting, tmux, Windows Terminal), a table of environment variables and a reference of provider fields with a local OpenAI-compatible server example.
- The status bar's `cost` reading counts child sessions once one has spent anything: `cost ≈$0.006 + sub $0.081` is the main session plus the child sessions run or resumed since the session was opened, and the two add up to the number `maxCost` compares. `/tasks` rows, the `/review` reviewer's child card and the review cards show that run's `N req · ≈$0.081 · cache 87%`. `/inspect usage` adds **By session**: rows for the main conversation, side questions, goal checks, cache-warming refreshes and each child session, with requests, input, cached input, output and estimated cost, and a total equal to the `maxCost` estimate.
- The status bar's `cache` reading names why the hit rate fell below half of the previous request's, for example `last cache 3% · tools changed`, `cache expired, idle 12m` or `provider miss, prefix kept`; the reason goes away with the next request that does not drop. `/inspect usage` lists these drops under **Large cache misses** with request numbers, and the `Cache miss` line ends with the same reason.
- `.agents/skills` is read in the working directory and in each parent directory up to the repository root; a skill nearer to the working directory wins over one with the same name further up. Outside a repository only the working directory is read. The `project-agents` source still switches them all.
- `AGENTS.override.md` is read first in each instruction directory and replaces the other instruction files of that directory only; the memory section of `AGENTS.md` in the same directory is still read, so `remember` keeps working.
- `--model` takes part of a model name. A name that matches no configured model exactly and fits no prefix rule is looked up as a case-insensitive substring of the configured model names; a name without a `-YYYYMMDD` date (or ending in `-latest`) is preferred, then the greatest in sort order, and stderr shows `Using relay/claude-sonnet-5 for "sonnet".` When the text matches models of several providers, startup stops with `Model "x" matches models of several providers: a/x, b/y. Use provider/model.` and exit code 2. `claude-*`, `deepseek-*` and `gpt-*` names still go to their provider unchanged. `default`, presets and `/model` take exact names.
- Three more `dialect` values for OpenAI-compatible endpoints: `together` sends `reasoning: { "enabled": true|false }`, `string-thinking` sends `thinking` with the level (`"none"` for `off`), and `enable-thinking` sends `enable_thinking: true|false` (Qwen on DashScope). None of them sends `reasoning_effort`. With no effort level set, nothing is sent, as with the other dialects.

### Security

- Resuming a session file in the interface no longer runs a compaction module named in it, and no longer takes `systemPromptFile`, `appendSystemPromptFile` or a summary template file from it. These follow your current settings, like the extension list.
- The reason an MCP server failed to start no longer contains values from its configuration. `clarook once` and the interface showed it, and a script or `tool_search` that needed the server passed it on to the model. `env`, `headers`, sign-in tokens, credentials in the URL, and credentials in the arguments are replaced with `[redacted]`, and the reason is one line of up to 300 characters. The same holds for the last line a server writes before it exits during a session.
- The data folder, `~/.clarook` by default, is created so that only your user can open it. An existing folder keeps its permissions; `chmod 700 ~/.clarook` changes them.
- Error messages of extensions that fail to load no longer send control characters to the terminal.
- An API key or token with a line break inside it, such as a token file with two lines, is no longer shown in the error message. The request is not sent, and the error names the header only. This applies to model providers, the model list, MCP servers, the llama.cpp router and Hugging Face.
- `clarook llama` removes control characters from model names, search results and error messages that come from the server before printing them.
- Resuming a session in the interface no longer takes the extension list, extension discovery, extension options or `afterEdit` from the session file. A session file written by someone else could name a module to load or a command to run after edits; these settings now always follow your current settings, as they already did in `clarook once` and `clarook rpc`.
- Text that reaches the screen without being cleaned can no longer send control characters to the terminal. The screen layer drops control characters such as ESC, BEL, backspace and carriage return, and only treats a CSI sequence as one when it ends in a letter it knows. Before, skill and template descriptions from an untrusted project, file names in `/files`, model names from a provider, memory entries and the inspector's event and context pages could reset the terminal, change its title or write the clipboard.
- A skills directory nested a thousand levels deep in a project no longer makes startup take about 20 seconds; it takes about 0.4 seconds again. Directories without ignore files no longer add a rule layer to every check below them.
- Windows: `clarook packages install` and `packages update` no longer run a `git.exe` or `npm.cmd` that sits inside a git package. Windows looks in the working directory before `PATH` when a program is started by name, and these commands run in the package's directory. `git` and `npm` are now resolved on `PATH` first, and a match inside the package directory is not used.
- Project instruction files (`AGENTS.md`, `CLAUDE.md`) and project skills that are symbolic links to somewhere outside the project root are no longer read. A cloned repository could carry `AGENTS.md` as a link to `/proc/self/environ` or a key file, and its content was sent to the model and written to the session file.
- When a provider endpoint answers with an error that echoes the request headers, the API key in that text is replaced with `[redacted credential]` before it reaches error messages, `--json` output, the session file, the request recording or an exported page.
- The `remember` tool no longer writes through a project `AGENTS.md` that links outside the project.
- Clarook no longer starts `git` when a session begins. It used to run `git status` in every repository, and a repository's own configuration (`core.fsmonitor`) can make that run a program before you have typed anything. The branch in the environment note is now read from `.git/HEAD`, also in a linked worktree, and the note no longer says whether the working tree is clean.
- `grep` and `glob` pass paths after `--`, so a file named `--pre=sh` can no longer make ripgrep run a program.
- Template and command discovery does not follow directory links, skips file links that point outside their directory, and skips files over 256 KiB.

### Changed

- `/tasks` lists reviewers after the tasks the agent started. A session started by a sub-agent is named `sub #1.1`.
- Menus number only the rows you can choose.
- The settings group page shows more settings on small terminals.
- `clarook sessions` shortens the names of sub-agent sessions.
- Ctrl+Z and the external editor in fullscreen mode no longer print part of the screen to the shell.
- Images are decoded and scaled in a worker thread, so the interface keeps responding. Esc cancels the step and keeps your draft.
- Images stored rotated (EXIF orientation) are turned upright before they are sent, even when they are within the size limits.
- A remote MCP server's redirect is followed only within the same address, or from http to https on the same host. Other redirects fail and name the target. Token requests of the MCP sign-in follow no redirect.
- Turns with many tools end sooner: with `sessionSync` at `turn`, the recorded bodies are forced to disk in the background, and only the session file at the very end holds up the turn.
- Typing in the `/model` list narrows it. Rows are no longer numbered, so a digit filters instead of picking a row.
- RPC `cycle_model` stays within `modelCycle` and skips models whose provider has no API key.
- On exit, an ignored file in a worktree that is identical to the one in the main checkout no longer keeps the worktree.
- Ctrl+C clears a draft first, also while a turn runs; one undo restores text, pasted blocks and images. With an empty input it asks before exiting, as before.
- MCP servers connect at the same time in the background, and the session starts right away. Before, they connected one after another and nothing could be sent until the last one was done: three servers that take 2 seconds each delayed `clarook once` by 6 seconds. The first request still waits up to 10 seconds for servers whose tools are declared to the model, a codemode script waits up to a minute for the servers it uses, and `"required": true` still holds the start. The status line shows which server a request is waiting for. A tool name conflict in a server that is not `required` no longer stops the session; the server shows as Failed. `codemode` and `tool_search` are declared according to the configuration, also when the server that needs them has failed.
- `@` file completion puts the closest name first: a file called `loop.ts` comes before names that only start with or contain `loop`, and those before files that merely sit in such a folder. Among equals, files nearer to the top come first. It used to list folders first and then everything by alphabet.
- After an `edit` succeeds, the transcript shows the change as it was applied, with line numbers and the lines around it, instead of the parameters of the call. The change is saved with the tool result in the session file and is not sent to the model; very large ones are not saved, and the parameters stay.
- The llama.cpp router client and the Hugging Face search were rewritten as Clarook's own code from the llama.cpp and huggingface_hub documentation. The commands and `/llama` stay the same except for the entries under Fixed.
- Code mode, cache warming and tool search were rewritten as Clarook's own code. They had stayed close to pi's source. Their behaviour is the same except for the entries below, and tool search returns the same order.
- In code mode, a script can replace built-in objects such as `JSON.stringify` or `Array.prototype.push` without breaking its tool calls, output or stored values. Before, those objects were frozen and such an assignment failed.
- A failed script reports the error name and the line it came from, for example `TypeError: … at script.js:3`, not only the message.
- When the model directly calls a tool that only scripts can use, the error says so and shows the call to write in a script, instead of `Unknown tool`.
- The built-in model list is refreshed from models.dev and now includes Claude Opus 5.6 and Claude Sonnet 5.6.
- When a machine has `python3` but no `python`, the environment note now says so, so the model no longer starts with a `python` command that fails. Nothing changes on machines that have both, or neither. Clarook only looks for the two names on `PATH`; it does not run them.
- Tool-heavy turns and resuming long sessions are faster. A line with a symbol such as `·`, `─` or `✓` is no longer segmented as a whole; routing a request no longer rebuilds the context three extra times; replaying history no longer refreshes the status bar for every event; and the placeholder view shown while a resumed session prepares is no longer rendered into the terminal scrollback. Measured on one machine against the previous build: 40 tool calls in the interface 557 → 467 ms, resuming a 300-step session 824 → 600 ms.
- The session file is no longer forced to disk before every request and every tool by default. The new `sessionSync` setting (`--session-sync full|turn|off`, default `turn`) forces it when a turn ends and once a second in between. A killed or crashed Clarook still loses nothing, because every event is handed to the operating system as it is recorded; after a power loss or system crash about the last second can be missing, and a tool that had just run may not be in the session. `full` keeps the earlier guarantees (a sent request, a tool call before it runs and its result before the next request are on disk) and now needs 7 syncs per request instead of 10; `off` never syncs. The setting applies to the whole process including sub-agent sessions, is changed in `/settings`, is not restored from a session file, and cannot be set by a project's `settings.json`. The uncompressed copy of a response is deleted after the next sync of the session file rather than at once; if the process is killed in between, that copy stays in the session's `.records` folder.

- A sub-agent session file that cannot be read no longer stops its parent session from opening. The session opens, one line names the file and the reason, `/tasks` lists it, and the file is left as it is; `clarook once --resume` and `clarook sessions export` print the same line. A record that cannot be read in the middle of the session's own file still stops the resume.
- `clarook sessions` and `clarook sessions prune` no longer list or count the session files of sub-agents as sessions of their own, and deleting a session deletes them with it. Before, `prune --keep 1` could keep a session and delete its sub-agent sessions, and deleting a session left them behind.
- `write` refuses once, and says so, when the file was deleted after the model last read or wrote it; writing again creates the file. Before, the path could not be written for the rest of the session.
- The config written on the first start has an empty `defaults`. Before, it listed every built-in default, and a config created that way kept the old value when a later version changed a default. Loading the `recommended` preset, or restoring one setting to its recommended value as a saved default, now removes the key instead of writing the current built-in value. Existing configs are not changed; remove a key from `defaults` to follow the built-in default again.
- Less work per request and per frame, with the same results. Preparing a request builds the context once instead of twice. Describing a request whose body differs from the plain context (an extension with `onContext`, a Model summary compaction, a side question during a tool run) no longer rebuilds the context once per earlier event: with 1,500 events it took about 640 ms per request and now takes about 3 ms. The `/tasks` log page draws a 4,390-event log in about 18 ms per frame instead of about 103 ms. Start reads the model catalogue cache once instead of twice.
- `preservation` defaults to `auto`: compaction keeps the smaller of about 20,000 recent tokens and a quarter of the model window. The old default, a fixed `tokens 20000`, left nothing to summarize on a window below about 36,000 tokens, so models with small windows (most local ones) never compacted. Windows of 80,000 tokens and more behave as before; between 36,000 and 80,000 the kept tail is smaller. A saved `preservation` is not touched, and a config file created by an earlier version has one: the first-run template wrote `"preservation": "tokens 20000"` under `defaults`. Change it to `"auto"` there or in `/settings` to get the new default; set `tokens 20000` to keep the old value.
- A sub-agent has one name everywhere: `sub #N` in the chat, the inspector tabs, the timeline and `/tasks`, and `review · sub #N` for the reviewer. Foreground or background is shown as an attribute. `/tasks` used to call them `FG 1` and `BG 3`.
- `/tasks`: the log shows one readable line per event instead of the raw session file, the stop key is offered only for running tasks, and the detail page starts with the result and the cost.
- The inspector's events page uses the same request numbers as the requests page and the chat, and shows two lines per event below 90 columns. The compactions page names the strategy as `/settings` does and labels its sizes (`replaced`, `stored`, `before`, summary request in and out). The request detail keeps at least half the screen for the block list. `/inspect fields` is in English.
- `/pipeline` wraps a reading onto a second line inside its box and switches to the list layout when the boxes cannot show the readings; the selected part's description is shown in full, and the Esc hint is never dropped. `/settings` shows one line per group when rows are scarce.
- The cache card states the hit rate the status bar shows: `Cache miss · hit N%` below one half, `Cache partly reused · hit N%` from one half up.
- The `write` result card says how many lines were written and whether the file is new (`4 lines written · new file`). Changing a setting leaves a chat line in plain words (`Cost details → On · this session`). The first line of the screen labels the path as the session file.
- Typing `/export`, `/share`, `/name`, `/tree`, `/clone`, `/import`, `/thinking` or `/hotkeys` answers with the Clarook command that does it.
- `pnpm demo tui`: the local fake model has two more keywords, `(写)` to write and edit a file and `(派)` to run a sub-agent, so `/diff`, `/files` and `/tasks` have something to show.
- `--continue` picks only sessions recorded for the current directory. With an absolute `sessionsDir` or `CLAROOK_SESSIONS`, every project shares one folder, and the newest session used to be resumed even when it belonged to another project, so tools ran there. Sessions without a recorded directory can still be picked.
- `clarook once` exits 1 when the reply was cut at the output limit, and `--json` reports `ok: false` with the text kept. The reason is printed to stderr in every output mode.
- `clarook once` handles SIGHUP like SIGTERM: the interruption is recorded, extensions are told the session is shutting down, and the exit code is 129.
- A reply that stops at the limit with no output while the input fills the context window is treated as a context overflow: Clarook compacts once and sends the request again, and the empty reply is not kept. When compaction cannot shrink the context, the turn ends with an overflow error.
- `clarook sessions` starts each row with the file name, which `--resume` takes as it is or as a prefix.
- A background process that a `bash` command leaves holding its output (`cmd &` without redirection) no longer fails on its next write. After the call returns, Clarook keeps reading that output and discards it, up to 64 MiB, and the tool result ends with one line saying the process is still running, its later output is not read, its next write after Clarook exits will stop it, and how to redirect it to a file. A redirected background process gets no such line and keeps running after Clarook exits; Clarook itself does not stop background processes. The same applies to `powershell` and to your own `!` commands.

- The system prompt's verification rule now reads "Before you finish, run what you changed the way it is used (its tests, a build, or the program itself) and check the output. Re-reading the code is not verification." It replaces "When tests or a build exist for what you changed, run them before you finish."
- When a command's output is cut, the note in the tool result says to search the full output or read part of it instead of rerunning the command. The path of the full output is still the last thing in the note.
- A project's `.mcp.json` now loads under project trust, the same decision as `.clarook` extensions: `--trust`, `--no-trust`, a remembered folder or `projectTrust`. The interface asks once on the **Project extensions** page, which lists the servers; the separate **Project MCP configuration** dialog is gone. One-shot, JSON and RPC runs skip the servers of an untrusted folder and continue; they used to stop with "Project MCP is not trusted" even with `--trust` or `--no-trust`. Trust is remembered per folder, so later edits to `.mcp.json` connect without another review. The project review lists each `.mcp.json` server's `command`, `args`, `cwd`, `url`, `env` and `headers` as written, so references to your environment variables are visible before approval, and shows control characters escaped. The session connects from the copy of the file the review showed.
- One-shot, JSON and RPC runs in a folder whose project resources are not trusted skip them and print one line to stderr naming the folder and how to allow it (`--trust`, `projectTrust: "always"`, or opening the interface there once). They used to stop with "Project extensions are not trusted". `clarook packages update` and session export follow the same decision.
- The bash tool description says that each call already starts in the working directory and that `read` takes a line range. Later runs show the `cd <working directory> &&` prefix is a per-session habit of the model (all commands in one run, none in five others), so the effect of this wording is not established.
- The command palette opens with Ctrl+P. Ctrl+K deletes to the end of the line in the main input as well. Configs that bind `app.palette` keep their key.
- The read tool description suggests reading a whole file, or one large range, instead of many small slices.
- The recent-history budget kept by compaction counts each image by its size (32-pixel patches, capped at 2,500, times 1.2) instead of a flat 1,200 tokens; an image whose size cannot be read still counts 1,200. A 64×64 icon now counts 5 tokens and a 4000×3000 photo 3,000.
- When `/review` lists more than 300 changed files, the paths past the first 300 follow under `Not included (read them yourself)`, up to 50,000 characters, instead of only their number.
- Invalid values for `--screen`, `--notify`, `--steering`, `--compaction-trigger`, `--compaction-reserve`, `--lifecycle-error-policy`, `--input-error-policy`, `--tool-prompts`, `--instructions-as` and `--execution` now report the setting's allowed values in the same form as every other flag. `--compaction-reserve none` leaves the reserve unset. `/set` shows the same descriptions as `/settings` for compaction trigger, execution, steering and tool prompts.
- Transient provider failures are retried up to three times, starting at 2 seconds, each wait at most 60 seconds, and a `Retry-After` of up to 60 seconds is waited out. Before, there were two retries starting at 0.5 seconds with waits of at most 8 seconds, and a `Retry-After` over 32 seconds failed at once.
- Ctrl+E in the main input moves to the end of the line, and the context workbench opens with Alt+E. Before, Ctrl+E opened the workbench and the line end was only on End.
- An unknown option that starts with `-`, such as `-x`, stops the run with `unknown option -x` and exit code 2. Before, it was sent to the model as the task; put text that starts with `-` after `--`.
- `--continue` opens the session whose file was written last and skips sessions without anything you typed. Before, it opened the session started last, even one that was opened and closed at once. A sub-agent's session file is never picked.
- `--resume PREFIX` no longer reports an ambiguous prefix when the only other matches are the sub-agent session files of that session.
- On Windows and in WSL, a follow-up is queued with Ctrl+Q, and undo is Ctrl+Z on Windows and Alt+Z in WSL. Before, these were Alt+Enter, which Windows Terminal keeps for full screen, and Ctrl+-.
- `clarook once` and `clarook rpc` exit with code 2 and one line when the config file is not valid JSON or the API key is missing. Before, they exited with code 1, and invalid JSON printed a stack trace.
- A link in a reply is clickable only when it points to a web or mail address, a `file:` URL or an existing file under the session directory; other targets are printed after the link text.
- `bash` returns once the shell has exited and its output has been quiet for 100 ms. Before, a command that left a background process running, such as `npm run dev &`, waited until that process exited or the timeout stopped the whole process group, server included. Background processes now keep running after the call returns and after Clarook exits, until the model or you stop them (`kill PID`); output they write after the call returns is not read. One that keeps writing is read until it goes quiet or the timeout stops its process group.
- Terminals that do not report 24-bit color (`COLORTERM=truecolor` or `24bit`, a `TERM` ending in `-direct`, or a recognized terminal such as kitty, WezTerm, iTerm2, Windows Terminal or VS Code) are drawn with the nearest of the 256 standard colors, and inside GNU screen only a `-direct` `TERM` gets 24-bit color. Before, every terminal got 24-bit color. `clarook themes show` uses the same color depth. Set `COLORTERM=truecolor` for a terminal that supports 24-bit color without saying so.
- The status bar shows the current git branch by default: the `branch` reading, read from `.git/HEAD` (also in linked worktrees) without running git. Before, there was no branch reading. A config that sets `statusWidgets` keeps its own list; remove `branch` from it to hide the reading.
- An unknown `dialect` on a provider stops startup with a message naming the provider and the allowed values. Before, any value was accepted and the effort level was sent as `reasoning_effort`.
- Default skill discovery respects `.gitignore`, `.ignore` and `.fdignore` files inside each skills folder, level by level; the repository's own `.gitignore` does not affect it. An ignore file that cannot be read is listed in the diagnostics.
- Images that MCP tools and extension tools return, including images an extension's result hook adds or replaces, go through the same size limits as `read` when the result is final: an oversized image is scaled down to 2000×2000 pixels and 4.5 MB, followed by the same line about the original size and coordinates. An image that cannot be processed is kept, unless the provider would refuse it (over 50 megapixels or over the byte limit); then one line with the reason replaces it. Images in user messages sent over RPC (`prompt`, `steer`, `follow_up`), by an extension's `sendUserMessage`, or by an `onInput` transform go through the same limits; the resize line, or the reason an image was dropped, is added to the message.
- Extensions: `ctx.session.sendUserMessage` returns a Promise of `{ id, paused }` instead of the object itself, because an image may have to be scaled first. Wrong arguments still throw at the call. While an image is being scaled, later messages from the extension wait behind it, and a failure after scaling rejects the Promise and is shown as an extension error.
- Text given on the command line as the first message is sent as text in the interface too: a leading `!` no longer runs it as a shell command, as in `clarook once`.

### Removed

- `pnpm evaluate` and its exercises. It compared two configurations without isolation; `pnpm compare` compares two commits inside containers.
- Clarook no longer approves tool calls. The `approve` setting and `--approve all|ask|policy|readonly`, the approval rules (`approval`, `projectApproval`, `subagents.approval`), `/set approve`, the approval dialog and the `approval` status reading are gone. Every tool call runs with your account's permissions; confine Clarook by where you run it (a container, a virtual machine or a dedicated user, with scoped credentials). To gate calls, an extension can supply `slots.approve`; the tools manual page has an example that asks before matching `bash` commands. The old flag and config keys stop startup with a message saying what replaced them.
- The per-file `.mcp.json` approval and its `mcp.trustedProjects` config key are removed. A config that still has `mcp.trustedProjects` stops startup; delete the key, and trust the folder (choose **Trust and remember**, pass `--trust` or set `projectTrust`) to keep using its servers.

### Fixed

- Exiting fullscreen mode left only the first line of the conversation in the terminal. The whole conversation is printed now.
- The HTML export of a session with thousands of turns took time that grew with the square of the number of turns.
- "compact unchanged" was repeated at every step of a turn, and its reason was missing after a resume.
- `/settings key value` printed the change twice.
- At 60 columns the header left out the session file, and the compactions page and the `/inspect` menu cut off text.
- A `crashes.json` that is a FIFO or very large blocked or slowed the start; entries dated in the future were announced.
- The resume command in the crash notice wrapped inside a word.
- When git fails to create a worktree, the message shows git's reason instead of its progress line.
- Tool results labelled as images whose bytes are not an image are replaced by a one-line reason.
- An API key echoed in a stream's error event or a WebSocket error frame is redacted in the error text.
- A small WebP file whose frame is far larger than its header says can no longer take gigabytes of memory.
- Cache warming stops after the `assemble` part is swapped.
- The installed package starts when `HTTP_PROXY` or `HTTPS_PROXY` is set. It used to stop with `HTTP_PROXY or HTTPS_PROXY is not a valid proxy URL` for every address.
- Restoring files no longer deletes a file that was removed and written again with different letter case on a case-insensitive disk, and no longer removes a dangling link that a write went through.
- Setting the system clock back no longer makes a loop run an extra time or stall.
- Ctrl+C while a worktree is being created stops at once and removes the unfinished worktree and its branch. A failed creation no longer leaves the branch behind.
- A worktree with files marked `assume-unchanged` or `skip-worktree` is kept on exit instead of being removed with their changes.
- Hooks defined in git configuration (`hook.NAME.command`) no longer run when Clarook runs git (git 2.55 or later).
- A git process still running when Clarook exits is stopped.
- Sub-agents keep their `sub #N` when another sub-agent's session file is missing, and new ones no longer reuse a number.
- A wrong value for `extensions`, `systemPromptFile`, `appendSystemPromptFile`, `model` or `compaction` in the config stops the start with a message that names the file.
- The folder of a new session file is forced to disk before the events that refer to the file, except on Windows.
- An MCP server that writes to stderr without line breaks no longer uses memory without limit and ends Clarook. A line is logged at 64 KiB at the latest.
- A syntax error in `.mcp.json` no longer quotes the file's content, which could contain a key.
- When an MCP server exits at startup, the message shows its exit code and the last line it wrote to stderr, for example `process exited (code 3): missing API token`. It used to say only `process is not running`. `clarook once` now prints failed MCP servers on stderr; the run continues.
- An extension that fails to load is named in the error, together with `--extension-discovery off`, which starts without the extensions found in folders.
- Markdown tables follow the column alignment written in the separator row (`:---:` centers, `---:` aligns right), also in cells that wrap.
- The up, down and page keys in the input keep the screen column. Between Chinese, emoji and Latin lines the cursor used to jump sideways, because the column was counted in characters.
- A llama.cpp download that stopped before it finished was reported as finished. It now fails with a message, `/llama` and `clarook llama list` show the model as `incomplete`, and picking it again continues it.
- Stopping a llama.cpp download no longer waits forever.
- Stopping a llama.cpp download while the server is still checking the files stops it as soon as the server answers. It used to say "cancelled" while the download went on.
- llama.cpp models are also found by the aliases the router reports.
- Wrapped text no longer gets an extra blank line before a word longer than the line, or a leading space where bold, code or another style ends at the wrap. Both happened only in styled text.
- Text after a double-underline code (`ESC[21m`) keeps its underline and its bold when it wraps. The code was read as "bold off".
- List items inside a Markdown quote keep the quote's color after the bullet.
- Tab completion lists folders whose names contain spaces among the folders, and preselects the first match when it is one of them.
- After an undo, the up and down keys no longer aim for a column remembered from before it.
- The transcript search box shows `No matches` in full in a 60-column terminal.
- Spare rows in the fullscreen layout are shared by the declared weights. Later parts used to get less than their share.
- Code mode has limits where a script or an MCP server could exhaust Clarook: a tool schema with repeated type names or very deep nesting no longer freezes or breaks scripts, unfinished calls may hold at most 16 MiB of arguments, the keys changed by one script total at most 1,048,576 characters, and an error message returned to the model is cut to about 4,000 characters.
- Editing a very long prompt was slow: in a 1,000-line prompt the Up key took 340 ms and a typed character 113 ms. Both now take under 1 ms. Undo keeps the last 1,000 steps instead of every step.
- Model search ranked by the first place the letters matched, so `opus55` listed Sonnet before Opus. It now uses the best match in each name.
- In fullscreen mode, changing the window width while reading earlier messages jumped to other content. The same text now stays at the top, and returning to the old width returns to the same line.
- `--resume` no longer leaves about eight lines of the placeholder screen (`no model`, `/login to add an API key`) in the terminal scrollback each time.

- A side question (`/btw`, a goal check, a review hand-off) that was interrupted before the provider reported usage no longer hides the cost reading for the rest of the session, and no longer makes `maxCost` refuse every later request.
- A sub-agent whose step limit differs from its parent's now keeps the session cost limit. Before, `maxCost` with `subagents.maxSteps` let the sub-agent run all its steps after the limit was reached.
- An image more than about 2000 times wider than tall (or the reverse) is resized instead of failing inside the image library; a tool that returned such an image no longer ends the turn without a result.
- `/goal CONDITION` typed while a `!` command is running, while input is being prepared or with no provider no longer sets a goal that never starts; the line stays in the input.
- `/review` and the working-tree page show file contents again when your git configuration sets `diff.noprefix` or `diff.mnemonicPrefix`.
- A failing `afterEdit` check with more than 50 KiB of output now shows the model the start of the output, where the first error is, and the path of the full output. Before, it showed a stretch from the middle.
- A worktree kept because of uncommitted files now prints commands that work: commit in the worktree, then merge, or discard it with `--force`.
- `/files` and `/review` show inserted or deleted blank lines.
- An extension flag whose value starts with `-`, such as `--offset -5`, is accepted without writing it as `--offset=-5`.
- `read` lists a directory that contains a dangling symbolic link.
- The exit line counts sub-agent spending the same way as the status bar (`≈$0.01 + sub $0.03`).
- The `maxCost` note in `/settings` now says that sub-agent sessions count toward the limit, which they always did.
- Token counts from a Chat Completions endpoint that are not non-negative numbers are counted as 0 instead of being joined as text or subtracted.
- A config file whose `defaults`, a preset or a provider is not an object now names that key instead of failing with a JavaScript type error.
- `clarook sessions export` and the other `sessions` subcommands say `session file not found` for a missing file, and resuming an empty session file in `clarook once` says the file is empty.
- A timeline row longer than about 2.8 hours writes its duration in hours and no longer pushes the cost off the line.
- The timeline of a turn (`/inspect timeline`) gives the same total cost and the same sub-agent rows live, after `--resume` and in the HTML export. Before, a resumed session and the export left the sub-agent runs out, so the same turn showed a lower cost. When a sub-agent's session file is missing, the turn shows no total instead of a low one.
- A sub-agent has one name everywhere, also after a resume: `sub #N` on its card, in `/tasks`, on the inspector tab, in the timeline and in the export. Before, `/tasks` named sub-agents from before the resume by the first characters of their ID, and a sub-agent started after a resume was numbered from `#1` again.
- `/session share` uploads the same timeline as the local export: sub-agent runs are listed by name with timing and request count. Their messages are not included.
- Upgrading from 0.1.4: a config with several retired keys lists all of them at one start, one line each (before, one per start). `compactionPrompt: "pi"` says the template was renamed to `checkpoint`. When the session folder is empty and `sessions/` in the working directory holds session files from an older version, `clarook sessions`, `--continue` and `--resume` say so and print the commands to list and resume them. Resuming a session without a recorded directory names the session file and no longer prints `Restored from session` before the error. A one-off run that fails while preparing no longer leaves an empty session file.
- `clarook sessions --dir D` ends with a resume command that works for that folder (`clarook --resume D/NAME.jsonl`).
- With `--worktree`, the header shows the worktree name when the session file does not fit beside it. Before, the worktree name was dropped first, at 80 columns too.
- Two processes editing the same `.mcp.json`, the config or the credentials: when one of them stalls on the disk past the lock's stale limit, it now gives up instead of overwriting the other's change.
- `clarook sessions` rejects an option it does not know and exits with code 2. Before, the option was ignored: `clarook sessions prune --dri DIR --yes`, with `--dir` misspelt, deleted sessions in the default session folder.
- Cache warming stops when the tool declarations of the next request differ from the ones last sent: a `/set tools` change, a tool loaded through tool search, MCP tools added or removed, or an MCP server changing a tool's description. Before, it kept resending the old declarations and paid for a cache the next request could not use. An MCP server that reconnects with the same tools, or adds tools that are not declared to the model, no longer stops it.
- A classifier that is not the OpenAI Decisions endpoint (a chat model used as a classifier, a local llama.cpp model) is priced with that model's own price, or no price when it has none. Before, every classification was priced at the Decisions rate. Chat classifiers also count the cached input the endpoint reports.
- `prompt.*` values in the config, in a preset and in a trusted project's settings are checked at start like every other setting; a value outside the allowed set is an error that names the file. Before, they were accepted without a check. `--prompt-sections` reports the same message as the config, and `--prompt-sections none` leaves the setting unset like other list settings.
- A project's `.clarook/settings.json`, `.clarook/packages.json`, `.mcp.json`, a theme file and `mcp-auth.json` are read when they start with a byte order mark, as the user config already was.
- Key hints in cards, `/help` and the inspect text show the key you bound, not the default one.
- One-line summaries of thinking and tool output are cut by display width and no longer split an emoji or run to twice the width with Chinese text.
- The model list writes a context window the way the header does: `200k` for 200,000 (was `195k`), `66k` for the assumed 65,536 (was `64k`).
- One-line summaries of model and tool text (folded steps, the inspector's message rows, tool descriptions in menus) drop terminal control sequences, as the conversation text already did. Before, a reply could carry a sequence such as a clipboard write into the folded step line.
- A cached-input or reasoning count that is not a non-negative number in a Chat Completions usage report is treated as not reported. Before, a string was joined onto the running count.
- `mcp-auth.json`, the project `packages.json` and the model catalogue cache are replaced through a temporary file in the same folder, like the configuration and credentials files, so a failed write leaves the old file. When one of them is a symbolic link, the link is replaced by a regular file and the file it pointed to is left alone.
- The status bar, `/pipeline` and `/tasks` write a cache share between 0 and 1% as `<1%`, like the inspector; before they wrote `0%`.
- `clarook --help` lists `clarook llama`, `clarook themes`, `--codemode-store`, `--mcp-reconnect`, `--save-inputs`, `--hide-cost-estimate` and `-p`.
- Closing the terminal window now ends the interface the way `SIGHUP` does: the session is saved, extensions get `session_shutdown` and the exit code is 129. Before, the end of terminal input often arrived before the signal and the interface left with code 0 and no shutdown.
- When compaction changes nothing because the recent history it keeps is larger than the whole conversation, the chat line says so and points to `/settings preservation`. This happens when `preservation` is set to a fixed `tokens N` larger than the trigger point.
- Expanded result cards (Ctrl+O) wrap long lines instead of cutting them, so the note about a background process can be read in full.
- `/files` numbered its explanation and file rows as if they were choices, and listed an undo that could not be chosen. `/inspect` showed 10 of its 15 entries. `/help` wrapped descriptions under the command column. Ctrl+P showed the same group prefix for every setting, and Ctrl+U did not clear the search. `/btw` showed half a sentence when the model went on to call a tool. `/diff` showed `+0 −0` for a binary file. Several counts said `1 steps` or `1 compactions`.
- The status bar cost no longer disappears for the rest of the session after one interrupted or failed request. Such a request returned no usage; the reading now shows the known part, and `/inspect usage` shows the same number on the main session's row as in the total. A request that returned normally without usage still leaves the cost unknown.
- Context overflow is recognised for many more providers and local servers (Ollama, llama.cpp, LM Studio, Together, z.ai, Groq, xAI, Gemini, Mistral, GitHub Copilot, Kimi, DashScope and HTTP 413), so these errors compact and resend instead of ending the turn. A throttling error that says `Too many tokens` is retried instead of being taken for an overflow.
- Starting Clarook in a directory that has been deleted prints one line and exits 2 instead of a stack trace.
- `clarook replay` has `--help`, prints one line for a missing argument or an unreadable file, and no longer prints a stack trace when its output is piped into `head`.
- `--help` listed the skill locations from before `.agents/skills` was read, and said skills are manual by default.
- In `/inspect timeline`, a side question whose answer arrived after the next turn started was counted in no turn's cost; a preamble written by `--instructions-as user` was counted as a turn; with no turns the footer still listed the turn keys. In the HTML export a bar that ran past the end of its turn covered the numbers beside it.
- `/settings` names the layers that set `extensionOptions` when the value merges your project settings with your config, or splits one extension's fields between layers, instead of `runtime value; source not recorded`.
- A stdio MCP server that exits or closes its input right after starting no longer ends a one-shot run with `uncaught exception: write EPIPE`. The failure is reported for that server and the run continues.
- Esc or an abort now ends the turn when an extension's `beforeToolCall` never returns, and an `approve` result that throws when read gives the call a result instead of ending the turn with an error.
- The Chinese manual pages for tools, sub-agents and sessions had several paragraphs on the wrong page; each page now mirrors its English page.
- An extension that returns `slots.providerRequest`, `slots.providerResponse` or `slots.stream` directly is no longer dropped when another extension returns `onProviderRequest`, `onProviderResponse` or `onStream`. Both run, in load order.
- With an extension providing `steering`, the session snapshot recorded `steering: custom`, which is not a value of the setting. It now records the built-in value.
- MCP OAuth: when two calls were rejected at the same time, the later rejection could trigger a second token refresh after the first had finished. A call whose rejected token is no longer the current one now retries with the current token.
- The inspector no longer labels a normally finished OpenAI-protocol stream as `capture interrupted`. A stream that ends with `[DONE]` is recorded as complete; one that is cut off before it is still recorded as interrupted.
- A local package given through a symbolic link (including macOS temporary directories) is stored and removed as the same package as its real path; `packages add -l` no longer writes a `./../../…` path that only works on one machine.
- A failing extension command names the command, the extension file and the error type: `/deploy (/path/ext.mjs): RangeError: …`.
- Confirmation dialogs for destructive actions (file restore, session delete, quit while working, extension `confirm`) stop at the first and last option; Down on Cancel no longer wraps to the destructive option.
- `/resources` lists user-level instruction files (`~/.claude/CLAUDE.md`, `~/.clarook/AGENTS.md`) under `User instructions` instead of `Project instructions`.
- **Undo last restore** no longer overwrites changes Clarook made after the restore; such files are marked `changed since the restore` and skipped unless you choose to overwrite. An undo that overwrote them can itself be undone.
- A write or edit that fails no longer leaves a file change in `/files`, and no longer makes an earlier restore skip that file as changed.
- A restore that wrote nothing no longer hides the previous restore from **Undo last restore**.
- After `/session directory`, restoring puts back the files changed in the current directory and lists the others, instead of refusing everything.
- A file changed through a symlink and through its real path restores to its original contents.
- File history keeps at most 16 MiB of previous file copies in memory, instead of one full copy per changed file.
- A file whose contents start with the zstd dictionary magic no longer stops later saves of that file; a copy that cannot be saved is reported when you restore.
- When every listed file has changed, the restore dialog starts on Cancel. Its notes and file lines wrap in narrow terminals instead of being cut off.
- Restoring files is refused while background sub-agents run. Turning `fileHistory` off in `/settings` stays in effect after `/session directory` or a reload.
- A Claude Code command, prompt template or skill with the same name as an extension command is hidden by it and reported in `/resources`; startup no longer fails.
- **Other provider…** downloads the catalogue again when the cache was written by an older version, and its empty message says whether the offline setting, a failed download or an already-complete config is the reason.
- Output piped or redirected to a file no longer carries color codes.
- An `@image` reference that cannot be attached reports the real reason.
- With the Chat Completions protocol, a tool call with an empty arguments string now runs as a call without arguments. It used to come back to the model as `Tool arguments are not valid JSON`; Anthropic and Responses already treated it this way.
- A value outside a setting's choices in the config file (`defaults` or a preset) or in a trusted project's `.clarook/settings.json` now stops startup with one message naming the setting, the value, the allowed values and the file, for example `Invalid screen "sideways" in defaults of ~/.clarook/config.json: screen takes alt · main`. Such values used to pass through unchecked. A value of the wrong JSON type is refused the same way, for example `Invalid mcpReconnect "github" in defaults of ~/.clarook/config.json: mcpReconnect takes a list of names`. `null` leaves the setting unset in that layer.
- A folder whose name starts with two dots, such as `..notes`, now counts as inside its parent: a package's `changelogPath`, a project `AGENTS.md` linked into such a folder, and the git lookup that skips binaries inside the repository. On Windows a package `changelogPath` on another drive is no longer read.
- On Windows, project trust is keyed by the path the system reports for a folder, so the same folder reached through an 8.3 short name and through its long name is one trust entry. A folder reached through a substituted drive may ask for review once more.
- A Chat Completions stream that ends with `finish_reason: "error"` before any tool call is retried instead of failing the turn.
- Endpoints that end a stream with `[DONE]` but never send `finish_reason` work: tool calls that arrived run, otherwise the reply ends. A stream cut off without `[DONE]` is still retried, and so is one whose tool-call arguments stop in the middle of their JSON. A stream that reports an `error` object before `[DONE]` is a failed reply: its tool calls do not run, and it is retried when no tool call had started.
- After a model switch, thinking written by another model is no longer sent to the new one as `reasoning_content`.
- Closing the terminal window (`SIGHUP`), or losing the terminal, saves the session and runs `session_shutdown` for extensions before exiting with code 129.
- `edit` matches a multi-line `oldText` in a file that mixes CRLF and LF line endings and keeps each untouched line's ending.
- `bash` reports `Working directory does not exist` when its directory was deleted or moved, instead of `spawn bash ENOENT`.
- When the full output of a long command cannot be saved because the temporary directory is not writable or is full, the command finishes and the result keeps the end of the output with the reason. Before, the command was stopped with an unknown outcome.
- On Windows, Clarook finds Git Bash through the `git` on `PATH` when Git is not in Program Files, never picks the WSL launcher `System32\bash.exe`, and no longer runs `where.exe` before every command.
- Fetching a git package no longer waits for a user name or ssh passphrase on the terminal; it fails with git's message.
- An MCP tool set to `direct` whose parameter names a provider rejects is no longer declared, so it cannot make every request fail. It stays callable from codemode scripts, `tool_search` does not load it, and `/mcp` lists it.
- A large bracketed paste no longer slows down with its size: 16 MiB used to take about 20 seconds.
- When the interface resumes a session (`-c`, `-r`), options given on the command line for this run (`--model`, `--effort`, `--steering-mode`, `--follow-up-mode`, `--part`, or the same keys in a `--preset` named there) win over the setup recorded in the session, as in `clarook once`. They used to be replaced by the recorded setup.
- `maxCost` counted a `fork` child session's copy of the parent's history again: each child now counts only its own requests, so the cap no longer stops early after forking. A child session whose provider reports no usage no longer counts as zero cost because the main session reported usage: each session is judged on its own, and the cap stops with `cannot be checked`.
- A JPEG with a fill byte before its first segment could hide its real pixel size from the 50-megapixel check and be decoded anyway (a 12000×12000 file took 10 seconds and 1.6 GB). The header reader now skips fill bytes and knows every frame marker.
- Chat Completions: an error object that arrives in the stream after the finish reason also makes the reply a failure, so its tool calls do not run. An error event without an error object no longer surfaces as a TypeError (Anthropic) or an empty message (Responses).
- When a session is resumed, flags defined by extensions that are given on the command line for this run are used again; since the previous change they were ignored without notice. If preparing the resumed session fails, text from a command line that also carried such flags is no longer kept as a draft with the flag values in it.
- Resuming a session after sending a message with a resized image no longer recalls more than you typed on Up: the resize line is left out, and with a text attachment in the same message the file body is too.
- A skill reached twice through a link inside the project is no longer reported as a duplicate name. A project skills folder that is itself a link to somewhere outside the project is skipped and listed in the diagnostics; before, only links inside such a folder were checked.

## [0.2.0] - 2026-11-29

### Added

- The approval prompt for a bash command offers "Always allow `<prefix> *` in this project". The rule is saved in the user config under `projectApproval`, keyed by the project directory, never in the repository. It applies in later sessions in that directory and in one-shot or RPC runs with `--approve policy`, and never in `readonly`. Compound commands still ask, and deny rules and the outside-directory check come first. `/set approve forget <rule>` removes it from the config.
- Undo file changes made by `write` and `edit`. Before either tool changes a file, Clarook saves the earlier contents, compressed, in the session's records. `/session tree` offers **Restore files** and **Select route and restore files**, and the new `/files` command restores to before any message and can **Undo last restore**. Files changed since Clarook wrote them are skipped unless you include them, and created files are deleted. Changes made by bash, by you, by sub-agents or by other tools are not covered. When only files are restored, a note for the model is put in an empty input box. Copies of a session keep the saved files. Turn it off with `fileHistory` in `/settings` or `--file-history false`. The model sees nothing new.
- Clarook reads `~/.claude/CLAUDE.md` as user instructions, before `~/.clarook/AGENTS.md` (`prompt.claudeInstructions`, `--no-claude-instructions`; on by default). `@path` lines stay as text.
- Claude Code commands in `~/.claude/commands` and the project's `.claude/commands` work as templates (`prompt.claudeCommands`, `--no-claude-commands`; on by default). Subdirectories become `dir:name`, arguments follow Claude Code (`$0` is the first), and Clarook templates with the same name win. `` !`command` `` lines are not run and `@file` references are not attached; `/resources` lists them per template.
- The manual's MCP page shows how to add web search with a search MCP server.
- `/login` has an **Other provider…** entry: pick one of about 300 providers from the models.dev catalogue that speak OpenAI chat completions, OpenAI Responses or Anthropic Messages. Clarook writes the provider entry (protocol, base URL, key variable) to the config and continues with the usual key dialog. Providers that need their own SDK or an account-specific URL are not listed.
- A fourth approval mode, `readonly`: read-only tools (`read`, `grep`, `glob`, `skill`, `tool_search`) run, every other call is denied without asking and the model is told to describe the change instead. Switch with `/set approve readonly`, `--approve readonly` or `defaults.approve`.
- Approval prompts for `bash` offer "Allow `<prefix> *` for this session", such as `git status *`. It allows later commands with the same prefix in this session only, and never a command that contains `;`, `&`, `|`, `<`, `>`, backticks, `$(` or a newline.
- Shell output given to the model folds a line or a block of up to 24 lines that repeats back to back into one copy plus `[previous N lines repeated M more times]`. On a recorded recursive traceback this turned about 12,800 tokens into about 260. The saved full output is unchanged.
- Pasting an image or text from the macOS clipboard (`osascript` for images, `pbpaste` for text). Not yet run on a real Mac.
- Text summaries from compaction end with one line naming the session log and the lines they cover, with a `grep` command for short excerpts, so the model can search the original history for an exact detail the summary dropped. In a controlled test on DeepSeek flash the model recovered 11 of 17 exact values the summary had dropped, against none without the line. The log also holds content excluded or rewritten with Ctrl+E, other branches and reasoning, which the model can then read back; `compactionLogPointer` (on by default) turns the line off.
- The request inspector shows, for every request, whether it kept the previous request's content as a prefix and the reported cache hit: `prefix kept · cache 92%`, `prefix changed at message 2 (context edit) · cache 3%`, `first request · cache not reported`. The label is in the list rows and the detail title, and is computed from the log for the visible rows only.
- Models that do not accept images get a placeholder instead: each request replaces images in user messages and tool results with `(image omitted: model does not support images)`, while the session keeps the originals for models that accept them. The capability comes from the models.dev input modalities, now kept in the catalog cache and the bundled snapshot (refreshed to 2026-11-25); `imageInput` on a model entry overrides it. Unknown models still receive images.
- `pnpm checkup` has a tenth check, `J`: each recorded HTTP body must keep the previous request's system, tools and every earlier message byte for byte, unless an edit, drop, compaction, model change or tool change lies between them. Check `A` compares the log's projection; `J` catches a provider adapter that rewrites earlier content on the wire. Moving cache breakpoints and output limits are ignored.
- `Ctrl+Z` suspends Clarook to the shell (`fg` resumes it), and a `SIGTSTP` sent from outside does the same instead of stopping the process with the terminal still in raw mode and mouse reporting on. The key is `app.suspend`.
- Skills in `~/.agents/skills` are discovered, as the built-in source `user-agents`.
- The captured HTTP JSON in the request inspector opens with a request layout: each field of the request in the order sent, its size and what it carries. The session directory and environment message is labeled as added by Clarook in the inspector and the context workbench.
- The user guide is split into one page per topic in `manual/` (English) and `manual/zh-CN/` (Chinese); the READMEs are now short indexes. The pages ship with the package, and the system prompt ends with one line naming the index and the page names, for questions about Clarook itself.
- With input or output redirected, `clarook` runs one turn and exits instead of drawing the terminal UI into the pipe. Piped input is placed before the task text: `git diff | clarook "Review this change"`. `clarook tui` forces the UI.
- The `system` theme (the terminal's own 16 colors), live switching between a theme's dark and light sets when the terminal reports a color-scheme change, and theme sources with shadowing marks in `clarook themes`.
- Prompt cache retention tiers: `cacheRetention` (`short` | `long`) requests extended retention (Anthropic `ttl: "1h"`, OpenAI `prompt_cache_retention: "24h"`); one-hour Anthropic cache writes are priced at twice the input rate.
- Scripts can list chat models with `models.getModelsOfType("chat")`.
- `/session share` previews destination, size and content counts before uploading.
- `/resources` reports a user `SYSTEM.md` or `APPEND_SYSTEM.md` shadowed by the project's.
- Running tools can report partial results through `ctx.onUpdate`; `bash` and `powershell` stream their output tail, the TUI shows it live under the call, and extensions and RPC clients receive `tool/progress` stream updates. Nothing is added to the session or the model input.
- Extension commands can seed and continue in a replaced session: `newSession({ setup, withSession })`, `switchSession(file, { withSession })` and `fork(position, { withSession })`, identical in the terminal and RPC hosts.
- Images produced inside a sub-agent are drawn in the expanded sub-agent block on Kitty-protocol terminals.
- An MCP server waiting for sign-in reconnects at the start of a run when its stored credentials changed outside the session.
- Keys local to the inspector, workbench, task panel, session picker, settings and dialogs are rebindable actions; hints follow the bindings, and startup validation checks conflicts per screen.
- Images appear in the request inspector and the `/tasks` log view on Kitty-protocol terminals.
- HTML export from the command line and over RPC carries extension tool views. Untrusted project extensions are never loaded for an export.
- `/mcp login` connects just the signed-in server when it had failed for missing credentials, so its tools appear without `/reload`.
- Extensions: `ctx.session.sendUserMessage` accepts validated images; `ctx.session.getSystemPromptOptions()`; `navigateTree` accepts `instructions`, `replaceInstructions` and `label`.
- `/mcp login SERVER ADDRESS` hands a pending sign-in the address the browser ended on, for a browser on another machine.
- A `powershell` tool for native Windows, off by default. Set `powershell: true` to offer it beside `bash`; it finds `pwsh.exe` or Windows PowerShell, or the executable named by `CLAROOK_POWERSHELL`.
- `clarook --version` (or `-v`) prints the installed version.
- A `redraw` setting: `cells` writes only the character cells that changed, and `rows` rewrites every changed line in full for terminals that measure character widths differently.
- Key bindings accept modified function keys and modified Escape, such as `shift+f1` and `ctrl+f5`.
- `clarook themes`: list themes, print a specimen screen, or export specimens as a web page with `--html`.
- Two built-in themes, `eagle` (feather gold, the default) and `raven` (feather purple), each with a set for dark and for light terminals. Clarook asks the terminal for its background, picks the set and raises the contrast of colors that would be too faint there.
- The breathing mark and the status sweep pass through each theme's feather sheen colors while Clarook works.
- An `animation` setting: `smooth` breathing and a sweep over the working label, `steady`, or `off`.
- A trusted project's `.clarook/settings.json` overrides your `defaults`, and its `.clarook/themes/` can be selected by name.
- `/session share` uploads the exported viewer as a secret GitHub gist through `gh`, after asking.
- `clarook update` prints the changelog sections for the versions it moved across.
- Mermaid code blocks in replies are drawn as character diagrams; the `mermaid` setting chooses `streaming`, `final` or `off`.
- llama.cpp router support: `clarook llama connect|list|load|unload|search|quants|download`, `/llama` in the TUI, a model list that follows the router's state, and decision models through `/v1/systemone`.
- `SYSTEM.md` and `APPEND_SYSTEM.md` in `~/.clarook` and in a trusted project's `.clarook` replace or extend the system prompt.
- `--extension` accepts `npm:` and `git:` sources to try a package for one invocation without declaring it.
- `clarook packages update` prints a package's changelog sections for the versions it moved across.
- Themes apply on `/reload`, and packages can carry themes in `themes/` or `clarook.themes`.
- Chat models as classifiers: a model marked `"classifier": true` on an `openai` protocol provider is offered to scripts through `models.classify`, answered from next-token probabilities.
- MCP OAuth: `/mcp login SERVER` and `clarook mcp login SERVER` sign in to HTTP MCP servers with discovery, dynamic client registration and PKCE; tokens are refreshed automatically and stored in `~/.clarook/mcp-auth.json`.
- `openai-responses` providers accept `transport`: `websocket` reuses one connection, `websocket-cached` also sends only new input items by continuing from the previous response, and `auto` falls back to HTTP streaming. Default `sse`.
- Cache warming: with `cacheWarming` set to `streaming` or `idle`, Clarook refreshes the provider prompt cache before it expires when the expected saving is at least $0.05. Off by default; needs a `promptCache` lifetime on the model. Extensions can override decisions with `onCacheWarmingDecision`.
- `clarook update` updates Clarook itself to the latest stable release with a pinned version, or declared packages with `--packages`, a source, or `--all`; `selfUpdateCommand` in the config replaces the npm command for other package managers.
- Inline images: tool-result and user-message images are drawn in the transcript on terminals with the Kitty or iTerm2 image protocol; `inlineImages` and `imageWidthCells` control it.
- HTML export colors fenced code with an embedded copy of highlight.js, and TUI exports include each extension tool renderer's output for calls and results.
- `offline` setting and `--offline` flag stop the release check and the daily model catalog refresh; `clarook update --models` refreshes the catalog on request.
- Project packages: `clarook packages install --local` declares a package in `./.clarook/packages.json`; it loads after the project directory is trusted, and a project entry replaces a personal entry for the same package.
- Configurable keys: a `keybindings` map in the config rebinds or disables the 15 application actions and the editor's `tui.*` actions; `/help keys` lists current bindings, on-screen hints follow them, and invalid maps stop startup with a message.
- Themes: a `theme` setting with built-in `dark`, `light` and `auto`, and custom palettes in `~/.clarook/themes/NAME.json`.
- Packages: `clarook packages install|remove|list|update` installs extensions, skills and prompt templates as one unit from npm, git or a local directory.
- `ctx.session` gains `setActiveTools`, `shutdown`, `getSettings` and `editMessage`. An extension can replace a reply as it ends while the journal keeps the original.
- Extensions can change how assistant replies are displayed with `transformMarkdown`, without altering the journal.
- Extensions can chain `onContext` handlers to transform each request's messages without changing the journal.
- Extensions can observe generation deltas with `onStream`.
- Extensions can rewrite provider requests with `onProviderRequest` and observe responses with `onProviderResponse`. Credential headers stay out of reach, and recordings show the body actually sent.
- Extensions can register and withdraw tools while a session runs, and exchange in-process signals through `ctx.events`.
- Extensions can take over the user's shell commands with `onUserShell`. A handler failure never falls back to running the command locally.
- An extension can steer a branch summary without writing it: return `{ action: "direct", instructions, replaceInstructions, label }` from `onBeforeOperation` for `summarize`.
- Extension commands can start a new session, switch, fork, navigate the history tree and reload resources through their context.
- Extensions get `ctx.session` to read session state (idle, model, thinking level, tools, commands, system prompt, context usage), change the model, thinking level, session name and labels, compact, abort, and send a message as the user.
- An extension `onInput` transform can return `images` to replace the attached images. Replacements are checked against their file signature.
- `autoRetry` setting (on by default). Turn it off to end a turn at the first transient provider error; RPC clients switch it with `set_auto_retry` and cancel a pending retry wait with `abort_retry`.
- Control a session from another process with `clarook rpc`. Commands receive an admission response while stream updates, journal events and the final activity outcome remain available on stdout.
- RPC clients can read a session they did not watch from the start: `get_messages`, `get_last_assistant_text`, `get_session_stats` and `get_entries` (with a `since` count), plus `set_session_name`. `get_state` now also reports the session id and name, thinking level, queue modes and message count.
- RPC clients can change the running session: `set_model`, `set_thinking_level`, `set_steering_mode`, `set_follow_up_mode`, `clear_queue` and `compact`, with `get_available_models` and `get_available_thinking_levels` to list the choices. Changes are recorded in the session journal and leave saved defaults untouched.
- More RPC commands: `cycle_model`, `cycle_thinking_level`, `set_auto_compaction`, `bash`, `abort_bash`, `get_tree`, `get_fork_messages`, `get_commands` and `export_html`.
- `once` and `rpc` now expand `/template` and `/skill` invocations, as the terminal already did.
- Change sessions on one RPC connection with `new_session`, `switch_session`, `fork` and `clone`.
- Extensions can interact with an RPC client: dialogs travel as `extension_ui_request` and `extension_ui_response`, notifications and status updates are forwarded, and extension commands can be invoked from a `prompt`.
- Edit an unsent draft with Ctrl+G in the configured external editor. Attached images stay with the draft.
- Press `e` on a context message to edit it directly. Saving or cancelling keeps the context inspector open at the selected message or text-block list.

- Resume another journal from the same SDK host with `switchSession(file, prepare)`. Subscribers follow the destination after a successful switch, while background tasks finish against their original journals.

- Load explicitly selected project extensions in the TypeScript SDK. The host awaits startup and skill/template discovery, exposes the resource catalog, and owns shutdown and disposal. A journal save retry reuses the completed shutdown.

- Browse and label session routes through the TypeScript SDK, preview their projected input and tools, and switch with an optional explicit branch summary. Both SDK navigation methods now await extension checks and return an explicit result. Applications can send the next prompt after an accepted switch or identify the extension that vetoed it. Selections survive closing and reopening the journal. The SDK also supports manual compaction and the existing run, streaming and compaction hooks.

- Export a headless TypeScript session host from the package root. A failed journal save rejects the current close attempt with the affected path. The host retains the writer so the application can repair storage and retry the save.

- Give sessions and independent copies stable UUIDs, record the immediate parent file on copies, and add threaded browsing and synchronous `re:` regular-expression search to the resume list.

- Render Markdown in user and assistant messages and summaries in standalone session HTML exports, including fenced code, lists and tables.

- Expose OpenAI Images generation and reference editing in root codemode when the official OpenAI endpoint has credentials. Share classification scheduling and cancellation, record modality usage in the original journal, and preserve explicitly displayed images through session export and restore.

- Expose native OpenAI Decisions classification in root codemode sessions with official OpenAI credentials. Resolve trusted models in the host and record each classification outcome and usage in the original session, including late receipts after cancellation.

- Maintain codemode execution, source parsing and declaration rendering inside Clarook, referencing fixed Pi behavior without importing its implementation package. Remove the runtime patch and concentrate original-call identity checks in history; share route derivation when preparing script state. Retain the existing tool contract, cancellation, JSON limits and branch facts.

- Preserve successful codemode JSON write sets in the original branch journal across scripts, compaction, recovery and copies. Register `codemode.store` with default `branch` and optional `ephemeral`; preserve fork isolation, explicit commit boundaries and last-commit-wins concurrency. Preserve special string keys in JSON snapshots and bundle the exact WASM dependency for installed consumers.

- Add isolated JavaScript code execution through a locally maintained Worker/QuickJS runtime, one shared direct/nested tool gateway, original parent-linked call facts, ordered text/images and explicit unknown outcomes. Preserve approvals, hooks, child tool limits, history recovery and copies; show source code and nested progress in the TUI. Register code-execution settings and default MCP exposure to codemode while retaining direct, deferred and hidden choices. Add runtime-only read/bash/MCP values without duplicating structured data in the event log. Keep non-chat models, durable workflows and native raw-code transport separate.

- Add per-server direct/deferred/codemode/hidden MCP exposure and ordered remote-name rules, local BM25 `tool_search`, next-request declarations and branch-local active selection facts. Preserve selections through copies, compaction and restoration; remove withdrawn/hidden entries and discard unresolved restored names at the first request. Share declaration projection across execution, estimates and inspection, retain child first-tool limits and isolate prepared MCP sources per scope.
- Register MCP policy fields in the settings catalogue with their original server targets. Add source-aware settings/command-palette entries, user/project edits with project digest review, extension read-only ownership and CLI field overrides. Show declared/discoverable/hidden counts without changing execution approvals; OAuth remains separate.

- Add extension-owned temporary MCP server registration with live connect/replace/withdraw, configuration precedence, scoped child snapshots, persistent first-tool limits and current source/status inspection through `/mcp` and `/resources`. Use synchronously owned bridge and connection leases before readiness, cancel opening attempts, reject stale entry points and retain failed cleanup responsibility. Rebuild registrations on idle-tree reload without adding settings or persistent connection definitions.

- Add extension-owned virtual model registration and cancellable per-request routing. Preserve the selected alias while budgets, usage, costs and request inspection follow the actual physical model and effort. Save optional branch-local JSON routing state in the original journal, isolate direct summaries, and preserve native-window provenance. Bind child tasks to their first actual model and effort using a single prepared scope; retain the physical execution frame through tools, continuation and nested tasks. Show selected → actual targets and unknown initial budgets in the terminal and actual targets in once JSON.

- Add complete `PreparedModel` execution preparation shared by CLI model choices and task dispatch. Task tools and runners now take `model`; `modelFor` returns the full prepared result for explicit child models and restoration. Bind independent compaction budgets to the actual child model, preserve them through nested dispatch, and evaluate automatic preservation against the current window instead of a captured parent window. Migrate all callers without legacy argument aliases; reuse loaded strategies and remove redundant TUI policy rebuilding.

- Add extension-owned configuration and native Provider registration before initial model selection. Share the scoped catalogue with model settings, login and resource inspection; support explicit key-free services. Rebuild registrations on reload, restore configured bases on unregister and roll back failed live adapter preparation. Refresh subsequent requests and model metadata immediately while preserving in-flight requests, selected effort and dispatched children. Retain removed model selections explicitly, and capture request-time prices for live cost estimates without persisting Provider definitions.

- Add ordered, cancellable `onResourcesDiscover` callbacks after root-session startup. Load explicit skill/template paths with session-relative and file-URL resolution, source-aware base-first merging, recursive skill ignore rules and shallow templates. Refresh slash completion and skill tools; complete only an untouched fresh Skills section while preserving edited/restored/reloaded systems, drafts, queued input, current tool descriptions and child catalogues. Reuse the original startup Promise and input-preparation owner in TUI and once mode.

- Add explicit `/reload` for an idle session task tree, using native Node hooks to refresh local ESM entries and their local-path dependencies. Preserve the original session/context, current choices, text/image drafts and paused user input; prepare a candidate before replacing the host. Keep trust and MCP review independent, report CommonJS/package restart limits, notify root startup only after activation and invalidate retired host actions. Release candidate hooks on failures without publishing them or adding a persistent state store.

- Discover personal and exact-session-root extensions with registered `extensionDiscovery` controls, deterministic ordering and physical-file deduplication for automatic sources. Review project modules before their first import; remember only explicitly approved roots, keep MCP approval independent and reject untrusted project modules in once mode. Preserve automatic source identity across preparation without saving it as explicit authorization; show sources and skipped diagnostics in `/resources`. Share imported declarations while instantiating root and child extensions separately. Keep help limited to explicitly selected extensions.

- Add read-only `/resources` inspection through the shared command catalogue. Show prepared resource sources, slash-command precedence, captured discovery diagnostics, MCP connection phases and saved instruction sources without rediscovery, module loading, model calls or session mutations. Preserve drafts and allow history-only review with explicit unknown/unprepared states.

- Preserve source paths and duplicate-skill selection evidence in typed discovery results. Pass resources and diagnostics together through startup, restoration and explicit prompt rebuilding; keep host-owned reporting and existing resource precedence.

- Add independent `steeringMode` and `followUpMode` quantity settings with default `one-at-a-time` and optional `all`, preserving steering timing and steer-before-follow-up priority across the existing queue.

- Add explicit in-process background tasks with exact-run status, waiting and cancellation, shared session-tree concurrency, original child constraints and recorded execution/report facts. Deliver automated reports at complete tool exchanges; preserve history edits, exclusions and compaction without automatic reinjection. Support configurable continuation or notification, `/tasks` inspection and cancellation, cross-session resource and approval ownership, graceful tree shutdown and one final noninteractive result.

- Show each child’s original recorded context constraints in its existing Ctrl+O expanded card, reusing strict identity validation. Distinguish built-in scope descriptions from customizable names, preserve read-only Ctrl+R inspection and leave missing or invalid identities unavailable for resume.

- Extend ordered, cancellable `onBeforeOperation` checks to eight explicit TUI actions and all four compaction boundaries. Support validated replacement compaction or branch summaries without a summary-model request; retain the last valid candidate until veto or cancellation. Keep independent `lifecycleErrorPolicy` (`continue` by default, optional `stop`) and one existing preparation/activity owner. Add source-owned startup, shutdown, committed-operation, agent-run and compaction notifications; report notification failures without rolling back completed work.

- Add cancellable extension `onInput` chains to TUI and once mode, with ordered transforms, local handling and `inputErrorPolicy` (`stop` by default, optional `continue`). Keep one preparation, preserve edited text/images through saved drafts, retain original command/attachment permissions and use existing steering and paused-input policies.

- Add per-server MCP resource lists, URI templates and reads under the independent `mcp_resource` namespace. Preserve opaque cursors and ordered text/supported images; describe other binary content without adding an artifact library. Keep remote-tool filters and approval namespaces separate.

- Add Ctrl+D permanent deletion in the resume selector with a default Keep confirmation. Share pruning’s writer lock and sidecar cleanup, check live root/child/candidate/unsaved ownership, preserve independent tasks and project files, and keep search, filters, drafts and the current session. Refresh actual files after a failed partial deletion without adding trash, undo or persistent state.

- Search all recorded user and assistant text in the resume selector, including older routes and originals later edited or excluded. Match words across separate fields, support quoted phrases, keep long text/file matching literal and rank names first in Relevance without changing Recent/Created ordering. Build the normalized text only for the open resume list, reuse palette navigation, and leave reasoning, tools, replacement text and model context untouched.

- Add transient folder and named-session filters plus Recent, Created and Relevance sorting to resume search, reusing recorded directory and conversation timestamps. Keep search text and drafts, exclude the current file across relative/absolute paths, and preserve existing list/prune/continue ordering. Resolve exact filenames and unique filename prefixes through the same CLI/TUI locator; reject ambiguous prefixes without opening a session.

- Add extension-command argument completion through the existing editor. Preserve full-prefix replacement, cursor suffixes and attachment precedence; keep empty results empty, catch callback failures and end cancelled local waits so slow callbacks cannot block later Tab requests.
- Add `/session export [FILE.html]` and `clarook sessions export FILE [OUTPUT.html]` for a self-contained local viewer of the full recorded tree. Preserve the selected route, branch labels, original text/images, context revisions and independent execution/model results. Escape embedded data, render text without interpreting HTML, load no external resources, and reject existing destinations without changing source sessions, drafts or running work.

- Add session-owned extension UI with deterministic noUI values, nested and asynchronous custom components, widgets/status/header/footer slots, replaceable editors, terminal-input and autocomplete hooks, working indicators and tool expansion. Preserve drafts/images and host submission, settle pending UI on detach, dispose components once and isolate late callbacks and component errors.

- Upgrade root-TUI `toolRenderers` to stateful components without a string-array compatibility layer. Pair execution and final model facts by recorded references, share state within the actual call/result pair, preserve host-owned status and recorded error/unknown reasons, and fall back on factory or subsequent component failures. Add custom-message and metadata-entry component renderers without persisting UI state.

- Add extension commands, argument completion and local shortcuts to help and Ctrl+K. Reject name/key conflicts, preserve source ownership and reserve host controls. Declare typed CLI flags as static module exports, resolve their values before one factory invocation, and expose next-session defaults through the registered `extensionOptions` setting.

- Add extension `sendMessage` and `appendEntry` through the existing event log. Custom text/images participate in model context while display details and metadata entries do not; require explicit `triggerTurn: true` to start a model turn. Preserve messages across recording, recovery and navigation without a second UI message store.

- Add session-tree view filters for all nodes, nodes without tool results, user messages, and labeled nodes. Preserve original node actions and traverse descendants of hidden nodes without changing session facts.

- Add explicit **Summarize and switch** for session-tree navigation. Summarize the departing route with current model/effort, honor edits and exclusions, commit target plus summary as one fact, and retain request receipts across restoration and route/tree copies. Keep ordinary selection free of model calls and preserve the source route on failure or cancellation.

- Add shared history-node labels in the original event log. Edit or clear labels through the session tree and search them across routes without changing model input or navigation eligibility. Route copies retain current labels only for copied targets and remap references; whole-tree copies keep all label facts. Preserve historical requests and independent copies.

- Add session display names stored in the original event log. Set or clear them through `/session name` and `clarook sessions name FILE [NAME]`; show them in the header, session list, resume search and event inspection. Keep names global across routes and outside model input. Copies inherit the current name, including older-position extraction, and can be renamed independently without moving files or creating a separate index.

- Add ordered text/image tool results across execution, MCP, file reads and all three provider protocols. Keep inline image bytes through save, restore and session copying; inspect execution details and edit individual text blocks without moving images.

- Add `/session tree` with searchable semantic positions, read-only input preview, idle selection and explicit Stop and switch. Keep current runtime resources and paused input; validate complete tool exchanges and current-provider replay before committing selection. Add separate route extraction and whole-tree duplication in the TUI and `clarook sessions` CLI. Save independent files without switching the current session. Preserve recorded bytes, signature restrictions, request usage and typed references; reject unsupported extraction before allocating a target. Remove the old fork commands without aliases.
- Add original-coordinate history queries and idle `Agent.selectHistory` with persistent route selection. Keep message/system edits, exclusions, compaction, plans, date anchors and child inheritance local to the selected route; preserve historical request inputs and current runtime choices. Share tool ownership through explicit result `callEvent` references and original-route lookup. Keep unconfirmed shell execution visible globally without injecting another route's command into current context.

- Add standalone Responses `Provider.compact` and `compactWire` transport. Replay complete canonical windows through `PreparedInput.native`, bind them to provider configuration, endpoint fingerprint and exact model, and reject cross-protocol replay. Preserve known usage on invalid successful compaction responses. Connect the opt-in `native` session strategy through original-log window facts, request reconstruction and inspection. Preserve unknown occupancy until ordinary usage recalibrates it; retain one-time overflow recovery without automatic text fallback.

- Add `compactionTiming` with `before-request` and default `before-and-after-turn` options throughout settings, presets, CLI and session recovery. Post-turn checks run only after natural completion in Automatic mode; failures preserve completed work and queued input keeps its steering rules.
- Persist `request/usage` for ordinary and summary calls at return, including known usage on final errors. Link assistant replies to their original request, price from that request’s model, and count receipts once. Preserve usage when a fork excludes the dispatch reply, retain unknown amounts, and distinguish compaction operation totals from individual calls.

- Add the optional `summary` compaction strategy and **Structured summary** composition: fixed-source initial/update/split-turn checkpoints, legal recent tool exchanges, clipped tool transcripts and cumulative file-call paths derived from the original log. Keep generic `llm` available as an option; show actual checkpoint instructions and implementation differences in setup details.

- Persist portable `tools/replay` facts for signed-thinking restrictions. Distinguish invalid blocks from context omissions, retain restrictions after failed requests and prefix copies, preserve earlier request inputs, and expose the facts in event inspection.
- Add `npm run check:package` to verify the built tarball in an isolated consumer through the installed CLI, native search and session recovery. Run package checks on Linux, macOS and Windows with a local fake model, including the minimum Node version on Linux.
- Add `EventLog.create` for one-time initialization from independently captured events. Copy referenced bodies before journal writes and reject invalid initial JSON before writer allocation; keep live append and recovery behavior.
- Add `slots.afterToolCall` for explicit ordered model-content, paired program JSON and error-flag replacement after immutable execution recording. Preserve unknown outcomes, distinguish post-processing failures from execution failures, stop local hook waits on cancellation, discard late patches, and keep factory-created child hooks bound to their own session.
- Record executor returns and errors as native `tool/executed` facts before ordered model-result publication, including SDK sessions without Recording. Link final results to their execution facts and inspect execution values independently of original output bytes and model results. Replace recording completion events without automatically retrying or reconstructing missing final results.
- Add `slots.beforeToolCall` for explicit argument replacement before final validation and approval. Preserve raw model calls, record final prepared parameters in `tool/arguments`, and expose both values in request and event inspection without requiring body attachments. Give approval immutable parameters and execution a private copy; keep factory-created child hooks bound to their own session.
- Save session directory bindings in the event history. Resume from another launch directory without changing the project root; explicitly choose and remember a directory for older sessions or moved projects through `/session directory` and `clarook sessions directory FILE DIRECTORY`. Keep current environment facts through compaction while preserving original history and saved instructions.
- Save complete tool declaration snapshots on the first ordinary request and actual definition changes. Inspect historical definitions without optional recordings; distinguish unavailable legacy evidence from an empty tool set.

### Changed

- The tools manual page states that approval is not isolation and how to confine an agent: run the whole program in a container or virtual machine with only the project mounted and `CLAROOK_HOME` inside it.
- Tool descriptions are shorter: sentences that repeated the tool's own error and result messages, its parameter descriptions or the base prompt, and notes on internals, are gone. The six tool definitions sent with every request drop from about 1,500 to about 950 estimated tokens. The `edit` errors for a missing, ambiguous or overlapping target end with `No edits were applied.`
- Request details lead with one line on what changed since the previous normal request (`Since request #1: 2 messages added, earlier text kept as prefix · tools unchanged`); the first request says `No earlier request to compare with` instead of listing unknowns. The summary and sent tabs now compare against the last normal request, skipping compaction-summary requests, as `pnpm checkup` does. The context workbench header is three lines.
- Menus no longer repeat the selected row under the list: the position joins the hint line, and details appear only for errors, rows cut off at the current width, or palette rows with extra details.
- `/settings` lists groups in everyday order (Model, Execution & control, Instructions & memory, Skills, Tools & delegation, Context management, Display, Drafts), and inside Tools and Execution the common settings come before code-mode, error policies and extension settings. `/set` is described as the quick switch for this session and `/settings` as every setting; user-facing text says "setting" or "quick switch" instead of "slot". While a turn runs the footer says `Enter add to this turn`. Both READMEs state that tools run without asking by default.
- The empty screen and the idle footer name `Ctrl+R` (what was sent) and `Ctrl+E` (edit what goes next), and both READMEs lead with them. The status bar says `(estimate)`, `last cache not reported` and `effort provider default` in place of `total unmeasured`, `n/a` and `Auto (omitted)`. The tools manual page has an Approval section: the default runs every call without asking, and it lists the modes, rule syntax and check order.
- The `bash` tool description now asks the model to set the `timeout` parameter for commands that may run longer than the default and says a shell `timeout` wrapper cannot extend it; a timeout result ends with the same advice. In benchmark sessions the model had wrapped commands in `timeout 300` under a 120 s limit and almost never set the parameter.
- Session recordings no longer save the adapter input of each request: the log rebuilds it exactly, and the request inspector, `pnpm replay` and route extraction already check against that rebuild. The HTTP request body and the raw response, which the log cannot rebuild, are still recorded. The inspector's input page always shows the input rebuilt from the log.
- Session recordings store request bodies and finished responses with lossless zstd compression. Each HTTP request body uses the previous one as its dictionary, with a full keyframe every 32, so the recording grows with what is new in each request instead of the whole context; a finished response is compressed and its plain copy removed. On the 34-task benchmark the recordings went from 195 MB to about 2.4 MB. Tool and shell outputs stay plain text. Recordings from earlier versions are not converted.
- `edit` rearranges three common argument shapes into the `edits` array before validation, as pi does: `edits` sent as a JSON string, a single edit object instead of an array, and one replacement at the top level (`oldText`, `newText`, optional `replaceAll`). Other shapes are still rejected, and the session keeps the arguments as the model sent them. Tools can declare `prepareArguments` for the same purpose.
- A provider stream that breaks after output has started is now retried automatically, like a stream that breaks before any output. Partial text, thinking and a half-received tool call are discarded, nothing from them is executed, and the new attempt starts with a clean preview.
- Skills are offered to the model by default: `prompt.skills.mode` now defaults to `auto`, so the system prompt lists each skill's name, description and path and the model reads a skill when the task matches. Set it to `manual` for the previous behavior.
- The built-in role prompt is now a short list of rules: prefer the dedicated tools over shell commands for files and batch independent calls, follow the surrounding code's conventions, leave files and changes you did not make alone and commit only when asked, run existing tests or builds for what changed, and keep answers concise with file paths.
- The default tool list is `read`, `write`, `edit`, `bash` and `fetch`. `grep` and `glob` are now offered only with the new `searchTools` setting, and `plan` now defaults to off. In measured runs models searched through `bash` and left these three unused while their definitions were sent with every request. Set `"searchTools": true` and `"plan": true` under `defaults` to get the previous list.
- The system prompt no longer contains the environment facts. The OS, shell, date and git state now follow the tool definitions, in the session directory message, so the system prompt and the tool definitions are byte-identical across sessions and providers with prefix caching can reuse them when the directory or the date changes. `prompt.sections` still lists `env`; removing it drops the facts from that message. Sessions started before this change keep their recorded system prompt.
- Session files now default to `~/.clarook/sessions/<project>/`, one folder per working directory, instead of `./sessions/` inside the project. In real runs the model kept exploring its own journal and recorded API exchanges there, and the folder dirtied the repository. Sessions already in `./sessions/` are not moved: set `"sessionsDir": "sessions"` to keep using that folder, or move the files.
- Faster start: Node's compile cache is enabled, and the YAML parser, the emoji width table and the word segmenter load on first use.
- The cached model catalog keeps only the fields Clarook reads (about 2.7 MB instead of 6.8 MB), so it parses faster at every start. An existing cache shrinks at its next refresh.
- Less work per step in the terminal UI: the session setup is no longer re-recorded on every event while a turn runs, repeated window titles and frames with no change are not written, and text measurement takes a short path for plain ASCII.
- Output truncation by byte limit keeps as many whole lines as fit. It used to drop lines in steps of a tenth and could keep fewer.
- Models declare cache lifetimes per tier with `promptCache: { short, long }`. This replaces `cacheTtlSeconds`, which is now rejected at startup.
- A new session started through the project trust or MCP review dialog no longer begins with an empty system prompt and no recorded directory.
- Exported pages follow the active theme instead of a fixed light palette; with the default theme the page is now dark.
- Extensions: an `onContext` failure is recorded as an `ext/event` of kind `context-error`; `onUserShell` and `onProviderRequest` handlers lose to cancellation.
- WebSocket transport: a reply that ends in an error frame is recorded as a complete capture.
- Main screen: an old image is deleted before the new one is drawn when an image moves rows; transcript images covered by an overlay are hidden until it closes.
- A sub-agent session now sends its requests through its own extension instance's `onContext`, `onProviderRequest`, `onProviderResponse` and `onStream`. They previously ran on the root session's instance. An error thrown by `onContext` names the extension.
- Installs from the npm registry now get pinned dependencies. The package ships an `npm-shrinkwrap.json` with the exact version and checksum of every direct and transitive dependency, and the four ranged dependencies are exact versions.
- The terminal interface is now Clarook's own implementation, and the installed package no longer depends on `@earendil-works/pi-tui`. Key bindings, editor behavior and Markdown layout are unchanged.
- Screen updates write only the cells that changed. In a recorded session the output dropped from 28.9 KB to 11.9 KB.
- A highlighted search match no longer tints the rest of its line.
- Copying a whole line from the transcript no longer includes trailing spaces.
- The `PI_IMAGE_PROTOCOL`, `PI_HYPERLINKS` and `PI_TRUE_COLOR` environment variables are no longer read; use the `inlineImages` setting for the image protocol.
- Formulas in replies are drawn by a new renderer: minus signs and primes use math characters, and matrix columns are separated by spaces.
- Theme roles are named by purpose and are all foreground colors: `text`, `muted`, `subtle`, `accent`, `accentDim`, `brand`, `danger`, `notice`, `success`. The old names (`ink`, `soft`, `faint`, `zhu`, `jin`, `green`, `seal`) and the background roles are rejected.
- The theme names `dark`, `light` and `auto` are gone. Set `theme` to `eagle` or `raven`; both follow a dark or light terminal by themselves.
- Clarook paints no backgrounds: diff lines and inline code are distinguished by foreground color, and body text uses the terminal's own foreground in the built-in themes.
- `once --resume` and `rpc --resume` now continue with the model, thinking level and queue modes recorded in the session. Command-line values and an explicitly named preset still win. Previously these runs used only the command line and saved defaults.
- Limit generated remote MCP tool names to 64 characters using the existing stable hash suffix; preserve legal short names, original remote filters and saved history. Literal rules using old long generated names need updating. Replace the typed `/inspect mcp` section with the canonical `/mcp` command. Share lossless JSON snapshot validation between router state and MCP registration.

- Separate Agent queue admission from activity completion: make `prompt` idle-only, reject old queue options and use synchronous `enqueue` acknowledgements. Require `onContinuationError` for automatic successor failures, including initialization before the first message. Keep the initial activity's original rejection while eligible pending work starts a new activity; preserve cancellation and paused-input rules. Migrate callers without compatibility aliases.

- Require `ToolResult` from tool executors instead of strings. Keep `structuredContent` runtime-only, save `details` with original execution, and discard stale program JSON when a post hook replaces content without paired data. Change Chat `toWire` to accept the message batch and return its wire messages and position map. Historical text facts remain readable without rewriting saved logs.

- Report decoded image byte counts consistently in request inspection and text replay, including padded base64 input.

- Give new child tasks independent UUID-based resume IDs, preventing copied parent history from reassigning old handles. Keep display numbers separate, show short `sub #N` headers, and resolve existing numeric handles only to their actual logs with the original identity checks.

- Fix one-shot JSON and event-stream usage summaries for new and resumed sessions. Preserve original request indices when counting the current invocation, and use the price snapshot of the prepared runtime.

- Preserve provider-reported usage when streams fail, including rejected output and interrupted SSE parsing. Keep error metadata and classification so failed summary calls retain their known costs.

- Count late summary usage by its original request after compaction failure or cancellation. Keep incomplete costs marked as unknown, prevent duplicate charges, and preserve settlement across session reloads.

- Publish extension and MCP cleanup operations before invoking release callbacks, preventing reentrant double disposal. Preserve the preparation error and cleanup failure, release candidate logs and allow another session switch when both preparation and cleanup fail.

- Preserve literal JSON property names and TypeBox schema metadata when capturing request tools and converting arguments. Keep tool declarations and approved execution inputs consistent for fields such as `__proto__`.

- Use Structured summary as the built-in compaction default: separate initial/update and split-turn checkpoints, a 2,000-character prefix per old tool result, a 20,000-token recent tail and provider output limits. Keep explicit saved choices and the named Model summary SDK defaults. Centralize startup and settings defaults on the selected composition.

- Explain full tool input, the structured checkpoint's 2,000-character prefix limit and conditional clear-then-summary behavior in compaction method details.

- Make the extra file-call appendix optional for Model summary and Pipeline with `compactionAppendCallPaths` (default off). Keep model-generated paths and original session history; Structured summary retains its cumulative inventory. Setting changes apply to future compactions only.

- Preserve unknown execution outcomes and possible-side-effects warnings when clearing old tool output. Check cancellation before and after text-summary and native-compaction provider calls, including direct strategy use. Disclose the structured summary's 2,000-character tool-result prefix limit in settings and reference details.

- Record independent summary inputs directly when they share no current message prefix, avoiding repeated historical projection during long-session compaction. Preserve exact request reconstruction and ordinary prefix reuse.

- Identify context rows by role and content instead of sparse event numbers. Use semantic labels in previews, prefix markers and action explanations; keep source references in message details and raw Events.

- Centralize context budget helpers in `src/context.ts`. Native totals and recorded request estimates can be `null`; consumers must distinguish unknown occupancy from zero. Use `requestInput` for complete prepared-input reconstruction; `requestMessages` returns readable messages only.

- Inherit session effort for built-in summaries and apply explicit per-call effort after passthrough settings. Add `purpose: "summary"` to provider call options: built-in adapters fix summary model/input, remove tool and remote-context entry points, and omit active cache-write configuration while preserving ordinary passthrough and output-format settings. Reject documented search-only Chat models for tool-free summaries and conflicting thinking/output budgets in summaries.

- Rename the summary template identifier `pi` to `checkpoint` without an alias, and its ordinary composition to **Checkpoint template**. Use the fixed `7d073328` initial prompt; update custom configuration using the former identifier.

- Require `PreparedInput` in `Provider.complete`, `wire` and `wireMap`, and in recorded requests. Pass `{ messages }` instead of a message array; update custom providers to read `input.messages`. Ordinary HTTP bodies and recorded JSON remain unchanged.
- Generate settings categories from the shared registry, with a dedicated Skills section. Show prepared skill body character counts and separate description/body token estimates in inspection and skill details; distinguish them from current model input.
- Replace `createTaskTool` with `TaskSessions.tool()`. Keep task logs and child identities across tool and runtime generations; require an existing `log` in `inProcessRunner` instead of accepting `startEvents` or an input `sessionPath`.
- Replace separate text and reasoning callbacks with one typed `onStream` interface across Provider, Agent and the turn loop. Include per-attempt lifecycle and tool argument updates, and show temporary tool generation progress in the TUI. Clear unfinished tool previews on retry, cancellation and failure; execute only from the complete response through existing validation and approval.
- Group single-file text replacements in the built-in `edit` tool's nonempty `edits` array. Match every item against the original file, reject overlapping targets, preserve per-item `replaceAll`, and write only after all checks pass. Reject the former top-level replacement arguments.
- Show each requested edit and its unique/all-occurrences range in tool previews and complete inspectors. Preserve historical parameter reading and keep context text comparisons independent of tool input formats.
- Apply Skills mode, sources, range and loading settings during future session preparation. Preserve the current system document and tools; share initial skill discovery with runtime assembly, and reuse prepared skills for explicit prompt rebuilds.
- Compare document changes, message text, complete tool declarations and provider-dependent replay state separately. Locate system text changes within known sections; distinguish captured HTTP byte changes from JSON structure and actual cache usage.
- Store system sections with stable identities, full text and enabled state instead of character-count metadata. Edit and toggle explicit sections; preserve saved manual instructions while prepared skills remain available for loading. System text is rendered from the recorded document.
- Route context edits, restores, exclusions, rewinds and retry preparation through one context operation module. Menus and execution use the same availability rules and report the actual affected input.
- Compare complete system documents, including removed sections, disabled text, identities, sources and enabled state. Keep empty system documents editable through the Custom section action.
- Start each built-in Bash call from its configured directory. Keep `cd` local to that invocation; remove cross-call directory tracking and the hidden output marker protocol.
- Explain stable tool definitions in the existing tool prompt controls. Keep task-specific preferences in messages and make the possible prompt cache impact of definition edits visible.
- Report observed token prediction gaps separately from drift stability in `checkup`, including absolute and relative gap summaries. Exclude missing or interrupted input measurements without treating them as zero error.
- Expose child step limits and delegation depth in `/settings`, Ctrl+K, presets and CLI flags through the shared settings registry. Move the two values from top-level `subagents` into `defaults.subagents`; reject the old locations. Explain step units, parent inheritance, type precedence and next-start scope. Existing child identities keep their original limits.
- Require positive integers for the three step/depth settings. Make explicit `--max-steps none` override saved finite limits; child `inherit` keeps parent-limit semantics.

- Clarify legacy signed-thinking replay: missing historical tool definitions alone do not invalidate original blocks. Retain the existing model and context-edit checks without adding a blocking or retry policy.

### Fixed

- An approval that was queued behind another one is checked with the same remembered rules as the prompt, so it no longer skips the outside-working-directory question.
- The terminal interface starts in about 290 ms instead of about 440 ms on the measured machine, and `--help` in about 190 ms instead of 300 ms: the command line and the public modules now ship as one bundled build, shared with extensions that import `clarook`. Stack traces name bundled chunk files instead of source files.
- Resuming a long session no longer re-projects the whole history for every past request: change and cache notes for folded steps are computed when the step is first shown. A 10,000-event session opens in about 0.3 s instead of 3.4 s.
- The status bar remembers its context estimate until the session or the model-visible tool list changes, which cuts a keystroke frame at 10,000 events from about 9 ms to 2.5 ms.
- A model request with one tool step makes 10 fsync calls instead of 14. The request is synced before it is sent and the full record after the response; a tool step syncs before it runs and after its result. In each sync the session journal goes last, so after a power loss no recorded event points at a body that is not on disk. After a power loss within about a second of a reply, that reply may be missing from the session.
- Tools allowed from the approval prompt for this session are kept in a session list shown by `/set approve` and no longer carry into the next session.
- `clarook --version` no longer loads the application: about 85 ms instead of 200 ms. The Mermaid renderer loads when a reply first contains a diagram.
- `@shot.png` in a message attaches the image instead of skipping it as a binary file. PNG, JPEG, GIF and WebP are recognised, through the same reader as a pasted image path.
- An unknown command that is a familiar name from another tool (`/clear`, `/new`, `/resume`, `/fork`, `/rewind`, `/undo`, `/cost`, `/status`, `/context`, `/config`, `/exit`) now names the Clarook way to do it. Nothing is run and no alias is added.
- The compaction note in the transcript says how many earlier events the summary replaced, the estimated size before, and what summarizing used; the strategy name and event numbers stay in `/inspect compactions`.
- On Windows, a `selfUpdateCommand` whose program is a `.cmd` script on `PATH` (`pnpm`, `yarn`, `npm`) now starts; it failed before with "not started or killed". Programs with an `.exe` are run directly as before.
- In `policy` approval mode, choosing "Allow this tool for this session" no longer silences the question for paths outside the working directory; that question is asked per path, as the manual says.
- Forking or copying a session no longer fails when one of its request bodies could not be written to the recording; the copy keeps the gap.
- Menus show a label that was cut off at the current width in full in the details below the list.
- On Windows, `clarook update` with the built-in command starts `npm` through the shell instead of failing with `ENOENT`. A configured `selfUpdateCommand` still runs exactly as given.
- Command hints that named commands which do not exist now name the real ones: the compaction card (`/inspect compactions`), `--help` (`/set toolprompts edit <tool>`), the slot usage messages (`/set <slot> …`), the manual's cache-warming pointer (`/inspect usage`) and the empty-screen hint. `/inspect mcp` works when typed, as its menu row already did.
- Commands run by the `bash` and PowerShell tools get a closed standard input, so a command that waits for input (a confirmation prompt, `cat` without a file) reads end-of-file at once instead of hanging until the timeout.
- On Windows, installing npm packages and git packages with dependencies no longer fails with `ENOENT`: `npm` is started through the shell there. Path completion now recognizes Windows absolute paths such as `C:\\dir`.
- A new session's directory message no longer says that earlier directory descriptions are historical and saved instructions are unchanged; those two sentences now appear only after the session moves to another directory.
- A failed `clarook once --json` run now reports `steps`, `requests`, `toolCalls`, `retries` and `usage` for the requests that completed before the failure, instead of only `ok`, `error` and the session file.
- Enter on a Tab completion menu for an absolute path (`look at /tmp/fi`) or a command argument path (`/open /tm`) accepts the completion instead of also sending the message. Enter after completing a command name, such as `/ses` to `/session`, still runs it.
- Prompt template arguments accept escaped quotes inside quotes: `"say \"hi\""` gives `say "hi"` and `'it\'s'` gives `it's`.
- In RPC mode, when a shutdown has already started (for example from an extension), the first `SIGINT`, `SIGTERM` or `SIGHUP` no longer cuts the cleanup short; a second signal still exits at once.
- When a bash command exits but a background process it started keeps writing until the timeout, the report now gives the shell's exit code and when it exited, instead of only saying the command did not finish. A command ended by a signal reports `128 + signal number` and the signal name, such as `143 (SIGTERM)`, instead of `-1`.
- HTML comments (`<!-- ... -->`) in Markdown replies are no longer shown as text.
- The terminal UI waits up to one second for queued terminal output before exiting, so the resets that turn off mouse and keyboard reporting are not lost on terminals with asynchronous writes, such as Windows.
- With the search tools off (the default), the bash tool description no longer tells the model to use grep and glob tools that are not offered, and a truncated directory listing no longer suggests glob. The role prompt names no tool, so disabling a tool or using PowerShell leaves no rule pointing at a missing tool.
- Cost estimates use the model catalog price when the config gives none. They reported `missing price` for such models in once mode, RPC and the terminal UI, although the selected model already carried the catalog price.
- A provider that answers with an error status and then never finishes the response body no longer hangs the request. The body read now follows the same stall timeout as the stream.
- Emit the final failure summary on one JSON line in `once --events --json`, including when saving the journal fails.

- Keep ordinary documentation in registered skill directories from taking the name of a declared skill.

- Closing a terminal session while a lifecycle-only extension is waiting in its startup notification now releases the startup wait and prevents later startup handlers from running on the retired session.

- Validate the origin of saved native compaction windows before handing them to directly injected providers. Route previews use the deferred tools selected on the target route.

- Release the original session’s journal lock when closing the TUI after switching away from a background task. Report unsaved session data as a failure in the once CLI’s final result and exit status.

- Let root sessions with codemode finish shutdown after a resource reload, even when the status line renders after the model registry is released.

- Read advertised Linux clipboard formats for text and images, and keep a filtered command or session picker open when Enter has no match.

- Preserve confirmed HTTP failures and provider request IDs for codemode classification and image generation when the response body is interrupted. Clarify the model instructions for classification fields and editing local reference images.

- Isolate MCP tool-catalog publication failures per session on shared connections. Preserve the conflicting session’s previous tools and record its own diagnostic while healthy sessions update; retain initial-install failure and connection-release behavior.

- Preserve selected and shadowed source paths for duplicate prompt templates without changing project-over-personal precedence. Keep valid personal templates when a project override is invalid, and scan identical personal/project template directories once.

- Share YAML frontmatter decoding between skills and prompt templates. Decode quoted and multiline template descriptions, handle BOM/CRLF headers without leaking metadata into messages, and diagnose malformed templates without losing valid siblings. Preserve skill validation, resource precedence and body line endings.

- Reject Continue during Agent finalization before unpausing input. Keep the pending-input panel open with a visible wait message; Continue during working and after finalization retains its existing behavior.

- Clean up owned and still-preparing once runtimes after fatal observer errors through one shared close path. Preserve fatal exit code 1 and preparation-error stderr/code 2; stop new success output after a known fatal error without changing observer errors to nonfatal.

- Honor server tool capabilities during MCP initialization and refresh. Keep externally cancelled request notifications with their originating session. Limit new resource tool names to 64 characters while preserving stable server and operation segments, and separate registered tool counts from remote directory counts.

- Reject public TUI submit and command calls after the view stops, preserving drafts, history and provider state. Keep `/quit` available while a live view is closing.

- Keep session discovery available after non-event JSON lines and continue reading later valid messages without rewriting files. Render CLI session dates, models, names and message previews as plain single-line text so recorded terminal control sequences cannot execute. Strict session recovery still rejects invalid event records.

- Unify callable command names across help, slash completion, Ctrl+K and dispatch. Preserve built-in > template > skill precedence, hide shadowed entries consistently, and include callable skills in completion. Reuse the existing history-position query when extracting a route.

- Reject invalid, blank, negative, fractional and unsafe `sessions prune --keep` counts before selecting or deleting files. Preserve explicit `--keep 0` and preview behavior; apply the same validation to programmatic pruning.

- Use one prepared request for automatic budget checks, request records and dispatch; rebuild after real compaction waits, including rejected or empty candidates. Count custom assembly at each preparation boundary without persisting temporary text into compaction history.
- Roll back model changes rejected by the event log while preserving successful observer reentry. Keep summary request timestamps from hiding date updates, and derive compaction help choices from the settings registry.

- Map intermediate compaction pipeline positions back to the original history so a waiting stage cannot cover newly appended input. Keep a single native replacement, add known stage usage instead of overwriting it, and identify known operation totals separately from complete billing estimates.

- Preserve usage returned after cancellation or failure, count individual summary requests correctly, and prevent aggregate operation usage from being counted again or attributed to the final request. Keep missing usage and prices explicit.

- Reject a compaction candidate when the original effective input changes during its wait. Preserve edits, exclusions and newer checkpoints, keep appended messages outside the candidate, and compare size reduction against the same current context. Record the skipped application reason for inspection and recovery.

- Reject summary responses that still request tools, even when the provider reports a normal end. Keep the original context without applying a checkpoint.
- Record explicit reasoning-effort overrides on compaction request events, matching the options already sent to the provider. Preserve built-in summary effort behavior.
- Keep the TUI running when the optional system link opener cannot start. Pass Windows URLs directly to the system handler instead of a command interpreter.
- Compare repeated tool failures using the final prepared arguments shared by approval and execution. Preserve original model calls and final model-result error semantics.
- Avoid losing MCP tool-list change notifications during refresh completion. Keep refreshes serial and preserve the last usable catalog on discovery failure.
- Stop reusing an MCP connection after its last session releases it, even while transport cleanup is pending. Keep failed cleanup available for retry without closing a replacement session's connection.
- Avoid repeatedly copying the event prefix when a new child inherits a long history. Reject existing journal or recording paths under the write lock, and centralize failed-candidate deletion in Recording while retaining write ownership during cleanup.
- Include nested task logs in saving status, manual retry, session switching and shutdown. Reuse live grandchild logs on follow-up, retain failed writes across switches, and protect borrowed logs while a replacement runtime is preparing.
- Avoid rebuilding unused intermediate event snapshots when writing a physical session fork. Use the existing Recording writer and JSON snapshot rules while preserving event order, referenced bodies, source history and failed-fork cleanup.
- Set the active cancellation signal before notifying pending-input and interruption observers. Reentrant interruption no longer duplicates cancellation records, newly queued input stays paused, and callback or recording failures still leave the run cancelled.
- Render child transcripts in committed event order when extensions append messages during synchronous event callbacks. Share the existing history-prefix projection with the main view while retaining recursive subscriptions, child-view start positions and cleanup.
- Keep error descriptions printable when a thrown value or optional error metadata cannot be read, preserving any message already obtained. Honor post-processing cancellation before formatting its exception.
- Give each saved MCP image or audio block a locally generated filename and create it exclusively. Reused or path-like tool-call IDs no longer overwrite earlier artifacts or select paths outside the session artifact directory.
- Match path approval rules against the resolved target instead of raw input spelling, so `src/../private.txt` cannot borrow a `src/**` allow rule or trigger its deny rule. Recognize ordinary `..`-prefixed names such as `..cache` as internal paths while preserving actual parent-directory checks for main and child approval.
- Commit accepted events before synchronous save-status observers run, and return their fixed event positions. Preserve buffered writes on I/O failure and reject appends to closed recordings without changing history.
- Bind ordinary and summary request recordings and setup-message edits to their original event positions. Render live history from the committed sequence so extension-appended events match replay.
- Approve the argument values that tools actually execute, closing mismatches caused by local scalar conversion while preserving raw history. Return locally rejected arguments as tool errors without prompting for approval.
- End OpenAI-compatible SSE consumption at `[DONE]` instead of waiting for physical response EOF. Preserve preceding usage, release the reader and keep incomplete completion reasons on the error path.
- Preserve reported array type errors in built-in tool arguments instead of converting single objects into arrays. Keep existing scalar conversion and raw argument history.
- Register Agent activity before publishing startup events or pending-input callbacks. Use `enqueue` for reentrant input and keep cancellation attached to the only active run across new input, pending continuation and retry.
- Expose immutable event-array snapshots to readers. Appending creates the next snapshot; external array mutations cannot reorder in-memory history or change event indices.
- Apply current user-message edits and exclusions to `userMessagesOnly` child contexts while retaining early requirements covered by compaction. Preserve images and the recorded system document.
- Reject model changes in the Agent interface while work is running, before changing selection or recording a model fact. Keep the existing idle-only model-switch behavior across callers.
- Exclude messages that survive a compaction from its replaced-message comparison and totals. Use the actual context projection so protected directory facts remain consistent across the workbench, inspector and replay.
- Pause undelivered input on cancellation, step limits, provider-aborted results and terminal failures that cannot hand off to new work. Keep previously paused follow-ups out of new questions until explicitly continued.
- Bind file and search tools, attachments, completion, skills, memory, approval, extensions, subagents and MCP processes to the session directory. Resolve explicit CLI resource files at launch and saved relative resources at the session root. Commit directory changes after the target view and resources are ready; cancellation or preparation failure keeps the previous binding and draft.
- Record a fresh complete tool snapshot after incomplete request history, even when its declarations equal an older snapshot. Newly generated replies then follow the existing known-change replay rules; unknown older blocks remain unchanged. Distinguish ordinary empty catalogs from temporary summary tools.
- Reconstruct compaction comparisons from the effective context at that historical boundary. Apply edits, exclusions, previous summaries and cleared results consistently in inspectors and replay; render source control characters as visible escapes. Replay compaction JSON now exports effective messages with their source event indices.
- Match context usage baselines to complete active tool declarations, including same-name description and schema updates before automatic compaction. Fall back for incompatible known catalogs and let fresh valid usage take over without counting tools twice.
- Omit earlier signed Anthropic thinking after known tool-definition changes. Retain eligible blocks produced from cleaned inputs, prevent revival when returning to old definitions, and preserve original request inputs across reloads without optional recordings.
- Render ordinary requests from their recorded input and count omitted thinking and redacted blocks individually. Distinguish saved opaque data from replay eligibility in inspectors.
- Label summary file trailers as paths referenced by read and write/edit calls, without claiming denied, unknown or unrecorded operations completed.
- Preserve the relative order of existing MCP tools during refreshes, including unchanged catalogs and reordered server responses. Apply fresh definitions and executors while only appending or removing actual catalog changes.
- Exclude interrupted or unmeasured input usage from context baselines while retaining the original usage records. Isolate forked children from parent measurements. Estimate custom assembly requests from their actual messages and stop reusing those measurements for the standard projection.
- Propagate history exclusions to Anthropic thinking replay without marking retained text as edited. Preserve earlier blocks, original records and Chat reasoning behavior.
- Reject incomplete MCP tool pagination and keep the previous catalog after failed refreshes. Clean up owned stdio pipes and POSIX process groups even after the direct server exits.
- End local command waiting after cancellation or timeout on POSIX as well as Windows. Preserve captured output, report unknown outcomes and stop collecting late output; normally completed commands still drain their streams.
- Preserve a child's original type, provider/model, actual tools, per-run step limit and remaining delegation depth for both in-process and restarted follow-ups. Reject unavailable original resources or depth and legacy logs without an execution identity before model execution. Keep preparation reserved until resource cleanup finishes.
- Restore `@` file completion using the bundled search executable, including consecutive files and quoted paths. Completion reads names without attaching contents or sending a request.
- Classify Anthropic completion reasons before granting tool execution. Reject unsupported or inconsistent completions; keep token and context truncation distinct from normal completion. Stop text-only truncation without automatic continuation.
- Refuse ineffective context edits and rewinds across compacted history. Retry only active assistant replies. Label the context view as the current projection and cost estimates as main-session only.
- Keep explicit file attachments from the original input independently of template substitution. Treat template and skill output as message text, preserve quoted attachment paths, and retain draft images, input identity and Alt+Enter delivery for custom commands.
- Require the offline compaction rehearsal and preview to produce a summary. Fit preservation budgets to their small test windows, recognize the current summary instruction in fake models, and verify that the following HTTP request contains the summary.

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
