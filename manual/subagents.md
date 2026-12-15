# Sub-agents

The `userMessagesOnly` child scope inherits prior user messages with current edits and exclusions applied, including early requirements covered by compaction. Tool results and assistant steps are omitted. Those early messages can increase child input size.

The `task` tool delegates work to a child context. Follow up by passing the exact ID from its result as `resume`. New children use `sub-` plus a full UUID, so copying parent history cannot reassign an earlier child's handle to a new task. The terminal shows short `sub #N` labels; these are display numbers, not resume IDs. Existing `sub-N` handles still refer only to their original child logs. Copying parent history does not copy child logs.

In the TUI, use Ctrl+O to fully expand a child card and inspect its own recorded scope name, original model and tools, steps per run and remaining delegation depth. Built-in scope descriptions are references; custom scopes can reuse those names. `No numeric limit` does not override a custom termination policy. Missing or invalid identity is shown as unavailable and does not enable resume. Ctrl+R inspects the child’s actual requests and context in read-only mode.

Tasks run in the foreground unless the model explicitly sets `background: true`. Background tasks keep their own contexts while the main conversation continues. Open `/tasks` to see their actual state, inspect results and logs, stop one run or stop the current session's foreground work and task tree. The main input can be ready while background work is still running. Execution completion and delivery of a report to the main conversation are shown separately; starting a task is not completion.

The start acknowledgement contains a run ID. The model queries `task({ action: "status", run: "exact-run-id" })`, uses action `"wait"` to import the final result, or `"cancel"` to stop that particular run. Follow-ups still use the child ID in `resume` and create a new run. Cancelling a wait leaves the child running. Results imported through `wait` use its ordinary tool response and are not automatically posted a second time.

Esc interrupts the foreground activity or its wait, leaving background tasks running. Background tasks share the project directory and their original tool permissions; assigning separate files is a coordination rule, not file isolation. Switching sessions keeps accepted background work alive in this process with the slots it started with. If A has a background task when you switch to B, A keeps its own journal. Closing Clarook stops its task trees, saves each journal and releases its write lock. Restarting restores recorded results or an unknown interrupted state, without automatically rerunning work.

By default, a background report can trigger a reply when its parent is naturally idle. Set `subagents.completion` to `notify` to wait for your next explicit action instead. Neither mode overrides a stop, step limit, inactive session or unrelated history route. Reports are marked as automated sub-agent output and do not grant user authorization. Noninteractive runs wait for background work and permitted continuation before producing their single final result.

The child keeps its original type, selected provider/model, actual tool names, per-run step limit and remaining delegation depth, including after restarting Clarook. Raising the current depth does not expand its delegation rights; reducing it below the original requirement rejects the follow-up. Missing original resources or an explicit type change also reject it before model execution. Older child logs without an execution identity remain readable but cannot be resumed. An extension's `approve` slot is the parent's current one; model aliases and tool implementations are not version-pinned.

Nested tasks keep their live logs across tool and runtime preparation. Saving status, Ctrl+S, session switching and shutdown include the whole task tree. Failed writes remain available for retry under the existing exit rules. Core integrations use `new TaskSessions(log).tool(options)`; keep that owner across runs and use `logs()` for final saving and release. Both task tools and `inProcessRunner` take a complete `model` prepared with `prepareModel({ provider, modelLocator, contextWindow, price?, effortLevels? }, compaction?)` from `dist/src/model.js`. Task tools accept a model getter for current-session choices; `modelFor(locator)` must return the same complete shape for explicit child models and restoration. Each dispatch gets an independent compaction configuration bound to its actual model window. Automatic preservation reads that window when compaction runs, including after model changes and in nested tasks. `inProcessRunner` also requires a prepared `log`.

For background completion in core integrations, pass the same owner as `tasks` to `new Agent({ log, provider, tools, tasks, onContinuationError })`. Configure it with `tasks.configure({ completion, maxConcurrent })`; subscribe to `runs()` snapshots for display. Shutdown calls `stopAll()`, awaits `waitForIdle()`, then saves and releases `logs()` and tool resources.

New child histories are captured per event and installed once, avoiding intermediate array copies during initialization. Core integrations can use `EventLog.create(events, { filePath, sourceRecording })` for the same behavior. It rejects invalid JSON before acquiring a writer, requires unused target journal and recording paths, and copies referenced bodies before writing history. Live `append` keeps the existing immutable snapshot rules.

Open these entries in `/settings`, switch to **Saved defaults**, and restart to use the new values. They also work in named presets and command-line flags:

| Setting under `defaults` | Default | Meaning |
| --- | --- | --- |
| `maxSteps` | unset / `null` | Main model steps per turn; no limit by default. `--max-steps N\|none` |
| `maxCost` | unset / `null` | Estimated session cost in US dollars; includes sub-agent sessions run since the session was opened. The status bar shows only the main session, so the cap can stop a turn before the status bar reaches it. See [Configure your setup](settings.md). `--max-cost USD\|none` |
| `subagents.maxSteps` | `null` / `inherit` | Steps per child run. A type's limit wins, then this setting, then the parent's limit. `--subagent-max-steps N\|inherit` |
| `subagents.depth` | `1` | Child generations from main. `1`: children cannot delegate; `2`: grandchildren allowed. `--subagent-depth N` |
| `subagents.maxConcurrent` | `20` | Active child runs across the session tree, including preparation, cleanup and resumed runs. Full capacity rejects new work. `--subagent-max-concurrent N` |
| `subagents.completion` | `continue` | Automatically process completed background reports, or `notify` to wait for your next action. `--subagent-completion continue\|notify` |

The two background settings also apply immediately through **Current session** in `/settings`. Lowering concurrency leaves existing work running and limits new dispatches.

One model response and its tool batch count as one step, even when the batch contains several calls. Compaction requests and transport retries are outside this count. A low cap can stop unfinished work; it does not tune reasoning effort, output tokens or concurrency. These numeric settings accept positive integers; `none` removes the main cap, while child `inherit` uses the parent cap, including no limit. Saved changes preserve the first constraints of existing children. Move old top-level `subagents.maxSteps` and `subagents.depth` into `defaults.subagents`; old locations now fail at startup.

## Review when a turn finishes

With `review` set to `changes`, Clarook checks a turn's work with an independent reviewer. It is off by default.

**When it runs.** A turn ends naturally: the model stops calling tools and nothing is queued. During that turn, at least one `write` or `edit` call in the main session succeeded. A turn without such a change is not reviewed and sends no extra request. A turn stopped by Esc, a step or cost limit, or an error is not reviewed.

**What the reviewer sees.** One message: your request that started the turn, verbatim, with attached images left out and noted; any messages you sent while the turn was running, marked as later instructions that win where they conflict with the request; then, for each file changed by `write` or `edit` in this turn, a diff of the content before the turn's first change against the file on disk now. When no diff can be made for a file (file history is off, the saved copy is missing, the file is binary or over 4 MiB), it gets the file's current content instead, with the reason next to the name. It does not see the model's replies, tool results or reasoning.

**What it can do.** It runs in a fresh context with only `read` and `bash`, in the session's directory, with its own copies of those tools. Its system prompt asks for three steps: list the task's requirements with weights; check each one by running code, tests or the program, with throwaway files in the system temp directory; and return a JSON verdict whose `done` is true only when a probe it ran showed every core requirement. It is told not to change project files, but there is no sandbox, so `bash` can still write. It stops after 20 steps.

**What happens next.** When it passes, the turn ends. When it objects, its feedback is added to the conversation as one user message, recorded as a turn-boundary injection, and the model continues. The message starts by saying that it is an automated review and not from you, and that its points are findings to check, not instructions: the reviewer has read project files and may repeat what they say. Then come `A strict verification pass determined the task is NOT yet complete.`, the unmet requirements and `Address these, then stop again only when the task is truly complete.` In the conversation this message is shown as one line under the verdict card, not as something you typed The next end of the same turn is not reviewed again. When the review cannot finish (an unreadable verdict, an error, the step limit, `maxCost`, or Esc), nothing is sent to the model and the turn ends as usual.

**Cost.** Each reviewed turn costs one reviewer session, plus the model's follow-up when the reviewer objects. Reviewer requests count toward `maxCost`; the reviewer also stops when the cap is reached.

**Where to see it.** The conversation shows `Review · checking N changed files`, the reviewer's session as a `review` child card (Ctrl+O expands it; Ctrl+R inspects its requests), and then a verdict card: `Review · passed` or `Review · 2 of 5 requirements unmet`, with one row per requirement (`✓` or `✗`, the requirement and the evidence). The card is restored on resume. `/pipeline` lists **Review after a turn** in the Loop stage; when it is on, the Loop box shows `review N✓ M✗` for this session. `/tasks` lists the reviewer runs. One-shot runs print `[review: passed]` or `[review: 2 of 5 unmet, continuing]` to stderr; `--events` and RPC carry the `ext/event` with source `review`.

**Differences from the method it follows.** The design follows the "task and changes" reviewer from published verification research, with three differences. The reviewer uses the session's current model unless `reviewModel` names another one; the research used a different model and did not measure a model checking its own work. The research environment kept the reviewer from changing the deliverable; here that rests on the missing `write` and `edit` tools and on the prompt. The research reviewed at delivery; here the trigger is a turn that changed files and ended.

| Setting under `defaults` | Default | Meaning |
| --- | --- | --- |
| `review` | `off` | `changes` reviews a turn that wrote or edited files when it ends. `--review off\|changes` |
| `reviewModel` | unset | `provider/model` for the reviewer; unset uses the session's current model. An unknown model ends the review with an error before any request. `--review-model PROVIDER/MODEL` |

Both apply the next time such a turn ends, also when changed through **Current session** in `/settings` or in `/pipeline`.
