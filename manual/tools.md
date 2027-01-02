# Tools and safety

Built-in tools read, write and edit files, run commands and fetch pages: `read`, `write`, `edit`, `bash` and `fetch`. The model searches through `bash`. More tools are off by default and turned on in `/settings`: `searchTools` adds `grep` and `glob` (bundled ripgrep, useful where `rg` is not installed or `bash` is disabled), `plan` adds a visible checklist, `subagent` adds `task` (see [Sub-agents](subagents.md)), `prompt.memory` adds `remember`, and `powershell` adds a tool of that name on Windows. The agent continues through tool calls until the model finishes. In fullscreen mode, PgUp/PgDn pages through the transcript; Shift+PgUp/PgDn selects a request, and Enter folds or expands it when the input is empty. Esc closes a view or returns to live output before interrupting a running turn. `/session` creates, resumes, navigates and copies sessions. Type in the resume list to search all saved sessions by their original user/assistant text, display name, model, directory or path. History, API bodies and original tool output are stored locally.

## Safety

Clarook runs every tool call with your account's permissions and does not ask first. A `bash` command can read, change or delete anything your user can, and reach any network your machine can. Clarook has no sandbox and no list of dangerous commands, and a prompt cannot make a model reliable enough to replace one. Decide what the agent may touch by deciding where it runs:

- Run it in a [container](#run-in-a-container), a virtual machine or under a dedicated user that can see only the project. Point `CLAROOK_HOME` at a directory inside that environment so the agent's config and login stay there, away from your real home directory.
- Give it credentials scoped to the task: a token that can push to one repository, a cloud role that can read but not delete.
- Keep the project under version control. `/files` restores files that `write` and `edit` changed, and in a trusted git repository most files that shell commands changed (see [Sessions](sessions.md)). It does not undo anything else a command did.

### Run in a container

This recipe uses Podman without root. The agent sees the project folder and its own data, and nothing else from your home directory. Save this as `Containerfile`, and add the tools your project needs to the `apt-get install` line:

```dockerfile
FROM docker.io/library/node:22-trixie-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git \
  && rm -rf /var/lib/apt/lists/*
RUN npm install -g clarook
ENV CLAROOK_HOME=/clarook
ENTRYPOINT ["clarook"]
```

Build the image once. Build it again with `--no-cache` to get a newer Clarook:

```bash
podman build -t clarook - < Containerfile
```

Then start it in the project folder. Do not start it in your home directory, because the current folder is what the container gets. The first line reads the key without showing it:

```bash
read -rs DEEPSEEK_API_KEY && export DEEPSEEK_API_KEY
podman run --rm -it --init \
  -v "$PWD:$PWD:Z" -w "$PWD" \
  -v "clarook-$(basename "$PWD"):/clarook" \
  -e DEEPSEEK_API_KEY \
  clarook
```

- **Project.** The folder has the same path inside the container. Changes the agent makes there are changes to your real files. Some of those files run on your machine later: git hooks and `.git/config`, package scripts, build files. Read the changes before you run git or a script outside the container. `:Z` lets the container use the folder on systems with SELinux, such as Fedora.
- **Key.** `-e` with only the name takes the value from your shell. The key is not in the image and not in the process list. For another provider, use its variable, such as `ANTHROPIC_API_KEY`. You can also leave out both key lines and use `/login`, which saves the key in the volume. Either way, commands the agent runs can read the key, so use one with a spending limit.
- **Sessions.** Config, login, sessions and personal extensions are in a volume, not in your home directory. The volume is named after the project folder. Each project gets its own, because the agent can write to it: with a shared volume, an extension left by one project would run in the next. Two folders with the same name share a volume unless you change the name. Sessions are under `/clarook/sessions`. They stay when the container is removed. For a folder named `app`, `podman volume export clarook-app -o clarook-app.tar` copies them out and `podman volume rm clarook-app` deletes them.
- **`--init`.** Runs a small first process that passes on stop signals and cleans up finished background commands.
- **Network.** The container needs the network to reach the provider. The agent's commands can use the same network, including other machines on your local network.

Arguments go at the end, for example `clarook once "Run the tests"` in place of the last line. Docker in rootless mode takes the same options. With a Docker daemon that runs as root, the agent's files belong to root and git refuses the folder, so do not use the recipe unchanged there.

### Project trust

A folder can bring its own code and instructions: `.clarook` extensions, packages declared in `.clarook/packages.json`, `.clarook/SYSTEM.md` and `APPEND_SYSTEM.md`, `.clarook/settings.json`, `.clarook/themes` and the MCP servers in the project's `.mcp.json`. These load only when the folder is trusted. Clarook decides in this order:

1. `--trust` or `--no-trust` on the command line decides for this run. Nothing is saved. `--trust` covers the folder you start in: if you switch the session to another folder, that folder goes through steps 2 and 3. `--no-trust` applies to every folder in the run.
2. A folder you trusted before loads. Choosing **Trust and remember** in the interface saves the folder's real path under `projectExtensionTrust` in your config.
3. Otherwise the `projectTrust` setting decides: `ask` (default), `always` or `never`.

With `ask`, the interface lists what the folder would load and asks **Load project extensions?** What you approve is in use at once: the project's extensions, settings, theme and MCP servers, in a new session as in a resumed one. To trust the folder later, use `/trust`: it opens the same review without leaving the session, with the same effect. If the list changed while you were reading, it is shown again. `/trust` is refused while the model is running. One-shot, JSON and RPC runs have no one to ask, so they skip the project resources and print one line to stderr naming the folder and how to allow it. Set `projectTrust` in your config, a preset or with `--project-trust`; a project's own `settings.json` cannot set it. Trust covers the folder itself, not its subfolders. Values from a trusted project's `settings.json` apply while that project is loaded and are not saved with the session: resuming the session with `--no-trust`, or after you removed the trust, uses your own settings. The same decision covers `.mcp.json`: the review lists each server's command and arguments, and a skipped or untrusted folder starts none of them. Remembered trust is saved per folder, not per file version, so later edits to `.mcp.json` or the extensions do not ask again (see [MCP](mcp.md)). When the repository root is trusted, the **Working tree** page of `/diff`, `/review` and `--worktree` may run git there (see [Sessions in a worktree](sessions.md#sessions-in-a-worktree)). Apart from these, Clarook itself does not run git in the project; git commands the model runs through its shell tools are its own (see [Sessions](sessions.md)).

### Gating tool calls from an extension

An extension can supply `slots.approve`. Clarook calls it before each tool call with the call (`name` and the prepared `args`), its origin (a sub-agent's name, or the tool that made a nested call) and an abort signal. Return `true` to run the call, `false` to refuse it, or `{ allowed: false, reason }` to refuse with a reason. A refusal reaches the model as a tool error, `The user denied this call: <reason>`. Sub-agents use the parent's slot. This extension asks before `bash` commands that match a pattern:

```js
// ~/.clarook/extensions/confirm-risky.mjs
const risky = /\b(rm|git\s+push|npm\s+publish)\b/;

export default (ctx) => ({
  slots: {
    async approve(call, origin, signal) {
      if (call.name !== "bash" || !risky.test(call.args.command)) return true;
      const ok = await ctx.ui.confirm("Run this command?", call.args.command, { signal });
      return ok || { allowed: false, reason: "not confirmed" };
    },
  },
});
```

Without an interface, `ctx.ui.confirm` answers no, so a one-shot run refuses those commands. A gate decides which calls start; it does not limit what a command does once it runs.

## Check after each edit

Set `afterEdit` to a command that should pass after every change, such as a type check or a linter:

```json
{ "defaults": { "afterEdit": "pnpm exec tsc --noEmit -p ." } }
```

or start with `--after-edit 'ruff check {file}'`. Clarook runs the command in the session directory each time `write` or `edit` succeeds; `{file}` is replaced with the changed file's path, already quoted for the shell, so write it without quotes of your own. When the command exits with 0, the tool result is exactly what it would be without the setting. When it fails, the change stays written and the first 2,000 characters of the output are added to the tool result, so the model sees the problem on its next step instead of several steps later. The inspector shows the result as the model received it.

The command comes from your settings and runs like a command you type yourself. A project can set it only through `.clarook/settings.json`, which needs the project trust described above. Keep it fast: it runs once per edit and the model waits for it. In a pipeline the exit code is that of the last command, so `tsc | head` never fails; leave the output whole, Clarook cuts it.

## Limit command output

When a `bash`, `powershell` or `!` command prints a lot, the model gets the end of the output: at most 2,000 lines and 50 KiB. The result says which part is shown and gives the path of a file with the full output, so the model can search the rest. Set `shellOutput` to change the 50 KiB, from 1 to 256:

```json
{ "defaults": { "shellOutput": 16 } }
```

or start with `--shell-output 16`. The tool description the model reads states the limit you chose. A new value in the config applies to sessions you start afterwards; a session you resume in the interface keeps its own limit. To change it there, give the option when you resume: `clarook -c --shell-output 8`. The session keeps the new limit, and its first request cannot reuse the prompt cache.

Output stays in the conversation and is sent again with every request, so a lower limit reduces the input tokens of long sessions. The cost is that the model may need another step to look in the file. `/inspect usage` estimates how much less input the current session would have used at 16 and at 8 KiB. The limit does not apply to `read`, to the `afterEdit` check, or to what scripts in code mode receive.

## Tool calls in detail

Built-in `edit` accepts `path` and a nonempty `edits` array. Each item has `oldText`, `newText` and optional `replaceAll`. Every item searches the same original file; matching, ambiguity or overlap errors leave the whole group unwritten. Each item requires a unique match unless it explicitly sets `replaceAll: true`. Valid changes are written together after all checks. Before validation, three common shapes are rearranged into the `edits` array: `edits` sent as a JSON string, a single edit object in place of the array, and one replacement given at the top level (`oldText`, `newText`, optional `replaceAll`). Other shapes are rejected. The session keeps the arguments as the model sent them. Tool previews show each requested replacement and its range; historical parameters remain readable. `edit` matches text with every line ending treated as LF, so an `oldText` copied from `read` output also matches in a file that mixes CRLF and LF lines. Lines outside the replaced text keep their own endings, the new text takes the ending of the line where the replacement starts, and a byte-order mark stays in place.

When a path does not exist as written, `read` and `edit` try the spellings macOS gives file names: a narrow no-break space before AM or PM in screenshot names, decomposed accents, and a curly apostrophe. When one of them exists, the tool uses that file and its result starts with a line naming the file on disk. `write` uses the path exactly as written: it replaces a whole file without looking at it, so it does not go looking for another file with a similar name.

Built-in `write` replaces a whole file, so it first checks that the file is still what the model last saw. When the model read or wrote the file earlier in this session and the file has changed on disk since (you saved it in an editor, or a shell command rewrote it), `write` does not overwrite it: the result is an error that says the file changed and to read it again. After a new `read`, the write goes through. When the file was deleted instead, the first `write` is refused once and says so; writing again creates the file. A file the model has not read in this session is written as before, and the check starts empty after a resume. `edit` has no such check because it already requires its `oldText` to match the current file. An overwritten file can still be brought back with `/files`.

When a write fails halfway, for example because the disk is full, `write`, `edit` and `/files` put the earlier contents back, or remove the partly written file if it did not exist before. A file over 20 MiB cannot be put back. If the file changes on disk while `write` or `edit` is saving the earlier contents for `/files`, nothing is written and the change stays. If that fails too, the error says that the file is incomplete, and the change is listed in `/files`.

Each built-in `bash` call starts in its configured working directory. `cd` affects only that call; use `cd path && command` to run elsewhere. Shell directory changes do not carry over to later calls. If the working directory no longer exists, `bash` says so and does not run the command. A command that starts a background process, such as `npm run dev &`, returns once the shell has exited and its output has been quiet for 100 ms. If the background process keeps writing, the call keeps reading until the output goes quiet or the timeout stops the whole process group. Clarook does not stop the background process when the call returns or when Clarook exits. In the TUI on Linux and macOS, `/tasks` lists it and can stop it, and a line on exit names each one still running; see [Background processes](subagents.md#background-processes). Elsewhere, stop it with `kill PID` or `pkill -f 'npm run dev'`. When it still holds the call's output after the call returns, the result ends with a line saying so. Clarook keeps reading that output and discards it, so the process keeps working during the session. After 64 MiB, or once Clarook exits, nothing reads the output any more, and the next write to it ends most programs. A background process whose output goes to a file is not affected and keeps running after Clarook exits: `npm run dev > dev.log 2>&1 &`. Esc and the timeout stop the process group only while the call is still running. While `bash` or `powershell` runs, the TUI shows the last five lines of its output under the call, refreshed at most every 100 ms, until the result arrives. In the result given to the model, a line or a block of up to 24 lines that repeats back to back three or more times is shown once, followed by `[previous N lines repeated M more times]`. The full output saved with the session is unchanged. When the full output of a long command cannot be saved, because the temporary directory is not writable or is full, the command still finishes; the result keeps the last part of the output and says why the full output is missing.

An `approve` slot sees the argument values that execution will use, after any local validation and supported scalar conversion. Arguments rejected by local validation return a tool error without reaching the slot; the original model arguments remain in history. OpenAI-compatible streams finish at `[DONE]` without waiting for the HTTP connection to close, preserving preceding usage information. A stream that reaches `[DONE]` without a completion reason counts as finished, and its complete tool calls run; a stream cut off before `[DONE]` is retried and none of its tool calls run.

While a model generates tool calls, the TUI shows each tool's name and received argument bytes. Retry, cancellation and failure clear unfinished tool previews. Execution uses the complete response after validation and the `approve` slot, if any. Provider and Agent integrations receive text, reasoning, tool argument updates and attempt lifecycle through the single `onStream` callback; the former `onDelta` and `onReasoning` callbacks have been removed. Partial updates are temporary display data, not saved conversation facts.

Extensions can record side events without changing which request owns its captured input and HTTP bodies. Main and child live transcripts follow the committed event order, including events appended by synchronous observers. Main-session replay uses the same sequence.

Extensions can supply `slots.beforeToolCall` to return `{ args: replacement }` before the `approve` slot; returning nothing preserves the prepared arguments. Replacement values go through the existing JSON argument validation and scalar conversion. Invalid replacements and preparation errors return a tool error without execution. The `approve` slot reads a fixed final snapshot, and execution receives a private copy. The original model call remains unchanged in history and future model inputs.

Each call that passes validation records its final parameters as a `tool/arguments` event, tied to the original assistant event and call ID. Inspect **Model arguments** and **Prepared arguments** side by side, including denied calls and sessions reopened without body attachments. Preparation does not prove execution. Recording start events reference the parameter fact instead of duplicating it. The hook uses existing slot replacement rules; factory-created children receive their own hook instance, while static SDK tool arrays keep inherited slots.

When an executor returns or throws, `tool/executed` records its result immediately, including SDK sessions without Recording. It replaces the former recording completion event. Inspect **Execution result** separately from **Original output** bytes and **Result for model**. The final `tool/result` references its execution event and is the only result projected into model input. Calls rejected before execution have no execution fact. A saved execution result without a final model result remains unresolved; restoring it does not replay the tool or substitute its original result. In-memory SDK users must persist their event log to recover it after exit.

Tool `execute` returns a `ToolResult` object with ordered `content` text/image blocks, optional runtime `structuredContent`, optional execution `details`, and optional `isError`. Text tools use `textResult(text)` from `src/tool-result.ts`; the old string return contract is removed. `read` returns PNG, JPEG, GIF, WebP and BMP files as an image block, within the existing 20 MiB whole-file budget; line ranges apply only to text. An image within 2000×2000 pixels and 4.5 MB of base64 is sent unchanged, unless its EXIF data says it is stored rotated: models do not receive EXIF, so it is turned upright and re-encoded. A larger one is scaled down to fit and re-encoded as PNG or JPEG, and a BMP is converted to PNG. The result then adds one line with the original and new size, the format and bytes sent, and the factor that maps coordinates back to the original. When an image that needs this step cannot be decoded, the result says so in one line and sends no image. The same happens for an image whose header declares more than 50 megapixels: decoding it would take hundreds of megabytes, so it is not decoded. Scaling a very large image, such as 8000×6000 pixels, takes a few seconds. It runs in a worker thread, one image at a time, so the interface keeps responding, and Esc stops it: a tool result then says the image was not sent, and a message you were sending stays in the editor. Images you attach with `@file`, a pasted path or the clipboard go through the same step. For an `@file` image the same line is added to your message; for a pasted image it is shown in the transcript only. Images that other tools return, such as MCP and extension tools, also go through it when the result is final, after extension result hooks; a scaled image is followed by the same line. If such an image cannot be processed it is kept unchanged, unless the provider would refuse it (its bytes are not an image, it is over 50 megapixels, or it is over the byte limit); then one line with the reason replaces it. Images in a user message sent over RPC or by an extension go through it after input hooks: the line, or the reason an image was dropped, is added to the message. Original execution and final model content can each contain inline image bytes. Execution `details` are saved for inspection; `structuredContent` is not separately saved in native events. Raw recording keeps its existing capture policy.

Extensions can supply `slots.afterToolCall` to return `{ content?, structuredContent?, isError? }` for a known execution result. Returning nothing keeps it unchanged. The hook observes the immutable model call, prepared arguments and executor result; the hook can replace the entire ordered model content, including images, its paired program JSON and its error flag. Replacing content without new `structuredContent` discards the old program value. Execution duration, outcome and history references stay fixed. Unknown outcomes and calls that never executed skip the hook. Post-processing errors become explicit error results while preserving the executor's original status. Cancellation ends the local wait, records an interrupted post-processing response and discards late patches; extension code must cooperate with its signal to stop. Tool hooks use the same child-instance ownership rules, and post-processing runs in call order before existing result annotations.
