# Drive Clarook over stdio

Run `clarook rpc` to control one session from an IDE or another process. Write one UTF-8 JSON object per line to stdin and read stdout continuously. Supply a string `id` to match a command with its response. Diagnostics go to stderr.

```jsonl
{"id":"a","type":"prompt","message":"Review the current changes"}
{"id":"b","type":"get_state"}
```

A successful input response has `data.disposition` of `started`, `queued`, or `handled` (consumed by an extension). A started activity later emits an `agent_settled` event with status `completed`, `aborted`, `stopped`, or `error`. Queued messages share the activity that delivers them. Journal events and stream updates arrive alongside responses. While working, the client can send `steer` or `follow_up` with a `message`, send `abort`, or query `get_state`. `prompt`, `steer` and `follow_up` accept `images` as `{ mimeType, data }` with base64 data; they go through the same size limits as images from `read` (see [Tool calls in detail](tools.md#tool-calls-in-detail)). Keep stdin open until you want to stop the session. EOF initiates shutdown and journal saving. Reading an image named with `@` takes a moment. Until the response to that message arrives, `abort` cancels it, and another message, `new_session` or `switch_session` is rejected, so nothing overtakes it.

A client that connects to a resumed session, or reconnects mid-session, can read what happened before it subscribed:

| Command | Fields | Response data |
|---|---|---|
| `get_state` | | `isStreaming`, `isCompacting`, `sessionFile`, `sessionId`, `sessionName`, `model`, `thinkingLevel`, `steeringMode`, `followUpMode`, `messageCount`, `pendingMessageCount`, `autoCompactionEnabled`, `autoRetryEnabled`, `cacheWarming` (`mode` and `status`) |
| `get_messages` | | `messages`: the context the next request would send |
| `get_last_assistant_text` | | `text`, or `null` when no reply has text |
| `get_session_stats` | | message and tool counts, `tokens`, `costStatus`, and `cost` when every request has usage and a price |
| `get_entries` | `since`: number of entries you already hold | `entries` after that count, `total`, and `head` (the index of the current route's leaf) |
| `set_session_name` | `name`; an empty string clears it | |

`sessionId`, `sessionName` and `thinkingLevel` are omitted when unset. `userMessages` counts typed inputs; `totalMessages` counts every message in the model context.

These commands change the running session. They are recorded in the session journal and never rewrite your saved defaults.

`clarook rpc --resume FILE` and `clarook once --resume FILE` continue with the model, thinking level and queue modes recorded in that session. A value given on the command line, or by a preset named there, takes precedence; stderr lists what was restored. Extension lists and `afterEdit` are never taken from a journal, in these modes or in the interface.

| Command | Fields | Notes |
|---|---|---|
| `get_available_models` | | `models`: `provider` and `id` pairs, the configured models and then the [catalogue models](models.md) |
| `set_model` | `provider`, `modelId` | Applies from the next request, also in the middle of a turn. Rejected while a summary is being written, for a model outside the list, when the provider has no key, when `maxCost` is set and the model has no price, or when only the current model can read the compacted context |
| `get_available_thinking_levels` | | `levels` the current model declares, or all six when it declares none |
| `set_thinking_level` | `level`: `off`, `low`, `medium`, `high`, `xhigh`, `max`, or `auto` to stop sending one | Applies from the next request |
| `set_steering_mode`, `set_follow_up_mode` | `mode`: `all` or `one-at-a-time` | |
| `clear_queue` | | Returns the removed `steering` and `followUp` texts. Messages queued by extensions stay |
| `compact` | `customInstructions` (optional) | Rejected while work is running; send `abort` first. Responds when compaction ends with `summary`, `tokensBefore`, `coversFrom`, `coversUpTo` and `strategy`. A session too short to compact gets `success: false` |
| `cycle_model`, `cycle_thinking_level` | | Move to the next choice. `cycle_model` stays within the `modelCycle` setting and skips providers without a key; an entry with an effort suffix also sets the level. `model` or `level` is `null` when there is nothing to cycle to |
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
| `get_commands` | | Extension commands, prompt templates and skills that a `prompt` can invoke as `/name arguments` |

The four session commands need an idle session with no background tasks; send `abort` and wait first. `cancelled: true` means an extension vetoed the change. After a switch, events come from the new session; use `get_entries` to load its earlier history. If the old session has been released and the new one cannot be prepared, the command fails and the RPC process exits with code 1.

`once` and `rpc` expand `/template` and `/skill` invocations the same way the terminal does. In `rpc`, a `prompt` that invokes an extension command runs it while idle and responds with `disposition: "handled"`.

Extensions can talk to the RPC client. `ctx.hasUI` is true, and `select`, `confirm`, `input` and `editor` emit a request on stdout and wait for the matching response on stdin:

```jsonl
{"type":"extension_ui_request","id":"…","method":"select","title":"Pick one","options":["first","second"]}
{"type":"extension_ui_response","id":"…","value":"second"}
```

Answer `confirm` with `confirmed: true` or `false`, and dismiss any dialog with `cancelled: true`. A dialog with a `timeout`, an aborted signal or a closed connection resolves as cancelled, and a late answer is ignored. `notify`, `setStatus`, `setWidget` (string lines only), `setTitle` and `set_editor_text` are sent without waiting. `custom` returns `undefined`; terminal-only methods do nothing.

## One-shot runs

`clarook once "task"` runs one turn and exits. Stdout carries only the result, in one of three forms. Notes, warnings and errors go to stderr, so `> file` captures the result alone.

- Without options, the reply text goes to stdout. On a terminal it streams as it arrives. In a pipe or a file each reply is written once it is complete, so text from a broken attempt that was retried never appears; a run with several replies writes each on its own line. Stderr ends with `[session: FILE]`, also when a request fails.
- `--json` prints one JSON object when the run ends.
- `--events` writes every session event to stdout as one JSON line, as it is recorded. With `--json` as well, the last line is the summary with `"type": "summary"`.

Fields of the `--json` summary:

| Field | Meaning |
|---|---|
| `ok` | `true` when the turn finished. `false` when it failed or the reply was cut at the output limit |
| `outcome` | `idle` (finished), `aborted`, or `stopped:REASON` (output limit, `--max-steps`, `--max-cost`) |
| `model`, `provider`, `selectedModel` | The model of the last request; `provider` and `selectedModel` appear when known |
| `steps`, `requests`, `toolCalls`, `retries`, `compactions` | Counts for this run only |
| `usage` | `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens` for this run |
| `estimatedCostUsd`, `knownEstimatedCostUsd`, `estimatedCostStatus` | Only with `--show-cost-estimate` |
| `text` | The last reply text, also when it was cut |
| `sessionFile` | The session file to resume with `--resume` |
| `tasks` | Sub-agent runs started in this session |
| `error` | Only on failure: the reason. The counts and usage are still reported, because requests made before the failure are billed |

Exit codes:

| Code | Meaning |
|---|---|
| 0 | The turn finished. A stop at `--max-steps` or `--max-cost` also exits 0; check `outcome` |
| 1 | The run failed after it started, or the reply was cut at the output limit. Stdout has the replies that completed, including one that was cut (on a terminal, also partial text); stderr has the reason |
| 2 | The run did not start: invalid config, missing key, unknown option, missing session file. One line on stderr |
| 129, 130, 143 | Stopped by SIGHUP, SIGINT or SIGTERM. The session records the interruption |
