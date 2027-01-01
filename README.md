# Clarook

**See what your agent does. Shape what comes next.**

Clarook is a terminal AI agent built around views. Each request, each piece of context, each stage of the loop, each file change and each dollar has a place where you can look at it and, where it makes sense, change it.

| You want to see | Open | What it shows |
|---|---|---|
| What was sent and what came back | Ctrl+R | Every request: body, response, returned reasoning, tool results, and whether the cached prefix held |
| What the next request will contain | Alt+E | The context as it will be sent. Edit or exclude parts; the original history stays |
| How the session is put together | `/pipeline` | The stages in execution order with live readings. Pick a built-in option or an extension part at each stage |
| What the session changed | `/diff` | Each file the session changed, shell commands in a trusted git repository included, as a diff from before the session to now, or one turn at a time with `[` and `]`. In a trusted project Tab shows the working tree and the whole branch from git, each file marked as changed by this session or outside it. `c` comments on a line, `s` puts the comments in the input. `/files` restores a file |
| Where tokens and money go | `/inspect usage`, `/inspect usage-all`, status bar | Tokens per part of the context and the estimated cost, plus the definitions sent with every request but never called, with the setting that removes each. `usage-all` adds up all saved sessions by day, model and project. `maxCost` stops the session at a ceiling |
| Whether the prompt cache went cold | the line above the input, the transcript | Before a request: the cache has likely expired and what the next request will re-read. After one: how much a cache miss re-read and how long the session was idle |
| Whether the work holds up | the review card | With `review` on, an independent reviewer runs the change and lists each requirement as met or unmet, with evidence |
| What a reviewer finds in the uncommitted changes | `/review` | An independent reviewer reads the working tree's patch and the repository's `REVIEW.md`, confirms each defect by reading or running code, and lists the findings on a card. They enter the conversation as one automated message, so you can ask for fixes |
| A quick answer without disturbing the work | `/btw` | A side question answered from the conversation so far, shown in an overlay. It never enters the history |
| Work that repeats on a schedule | `/loop` | A prompt that runs as a full turn every few minutes or hours, with the time to the next run in the status bar and each loop's spending in the list. Never injected into a running turn |
| Whether the work has reached a goal | `/goal` | After each turn the same model checks your condition against the conversation and says why it holds or not; the next round starts until it holds. Each check is one extra request |

```
  Pipeline  /pipeline   [This session]  Saved defaults  Tab to switch
  ┌›Input ────────────┐   ┌ Instructions ─────┐
  │ 0 handlers        │   │ 1/1 sections      │   prepared once per session
  │ queue 0           │   │ system ~223       │
  └─────────┬─────────┘   └─────────┬─────────┘
            ↓←──────────────────────┘
  ┌ Context ──────────┐   ┌ Compaction ───────┐   ┌ Request ──────────┐   ┌ Model ────────────┐
  │ ~1.3k / 8.0k      │ → │ Structured        │ → │ 5 tools · with    │ → │ fake-agent        │
  │ built-in          │   │ summary           │   │ guidance          │   │ cache 0%          │
  │ projection        │   │ auto ~4.0k · 0x   │   │ cache short       │   │                   │
  └─────────┬─────────┘   └───────────────────┘   └───────────────────┘   └─────────┬─────────┘
            ↑                                                                       ↓
  ┌ Loop ─────────────┐ ←──────────────────────────────────────────────── ┌ Tools ────────────┐
  │ After each step · │                                                   │ One at a time     │
  │ no cap            │ → idle: the turn ends                             │ every call runs   │
  │ last turn 1 step  │                                                   │                   │
  └───────────────────┘                                                   └───────────────────┘
```

`/pipeline` in a 100-column terminal. Each box shows what that stage is doing in the current session; Enter opens its choices. Below about 84 columns, or when the window is too short for the boxes, the same stages are drawn as a list.

**Build your agent.** Choose models, tools, skills and strategies in `/settings`, for the current session or as a saved default, then save the setup as a preset.

![Clarook setup: independently configurable components](assets/clarook-setup.png)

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

Tool calls such as file edits and shell commands run without asking, with your account's permissions; limit what Clarook can reach by where you run it (see [Safety](manual/tools.md#safety)).

Inside Clarook, use `/help` for commands and keyboard shortcuts, and `/settings` for configuration.

Menus use arrow keys to select, Enter to confirm and Esc to go back. Settings show their actions below the list; use ←→ to select one.

Run `clarook --help` for startup options and `clarook --version` for the installed version. `clarook inspect` in a second terminal follows a running session (see [Work and resume](manual/sessions.md)).

When input or output is not a terminal, `clarook` runs one turn and exits, the same as `clarook once`: `git diff | clarook "Review this change"` or `clarook "Summarize this repository" > summary.txt`. Piped input is placed before the task text in the same message; with no task text, the piped input is the task. Only a pipe or a redirected file is read. A Node program that starts Clarook (`spawnSync` with `input`, execa, zx) passes a socket, and Clarook does not read it, because a socket the caller never closes would wait forever. From Node, pass the text with `--prompt`, or write it to a file and redirect it. `clarook tui` forces the terminal UI.

Clarook lets Node keep compiled code in its compile cache so later starts are faster. Set `NODE_DISABLE_COMPILE_CACHE=1` to turn that off, or `NODE_COMPILE_CACHE` to choose the directory.

To update to the latest release, close Clarook and run:

```sh
clarook update
```

It asks npm for the latest stable release and, when that is newer, runs `npm install -g clarook@VERSION` with that exact version. `--force` reinstalls the current version. `clarook update --packages` updates every declared package, `clarook update SOURCE` updates one, `clarook update --models` refreshes the model catalog from models.dev now, and `--all` does all three. If Clarook was installed by another package manager, set `selfUpdateCommand` in the config to an argv array, for example `["mise", "use", "-g", "npm:{packageName}@{version}"]`; `{packageName}`, `{version}` and `{installSpec}` are filled in. A source checkout is not updated this way; update it with git. If npm cannot be reached, nothing is changed. After a successful update, `clarook update` prints the changelog sections for the versions it moved across.

Clarook makes two connections on its own: the release check at startup and a daily background refresh of the model catalog. The release check shows a manual update command; turn it off in saved defaults with `/settings checkUpdates`, or start with `--no-check-updates`. Set `offline` (or pass `--offline`) to stop both connections; the cached or built-in catalog is used instead. Model requests, tools and commands you run yourself still use the network. `/help update` shows update instructions.

To run without a global installation, use `npx clarook@latest`.

A prebuilt package is also available in [GitHub Releases](https://github.com/hirovel/clarook/releases): `npm install -g https://github.com/hirovel/clarook/releases/latest/download/clarook.tgz`.

An install from the npm registry gets pinned dependencies: the package carries an `npm-shrinkwrap.json`, so every dependency, direct or transitive, is installed at the exact version and checksum Clarook was tested with. `clarook update` installs the same way. npm applies that file only to registry installs; installing the release tarball by URL or from a file pins the direct dependencies only.

## Documentation

Each topic has its own page in [`manual/`](manual/):

- [Inspect and edit context](manual/context.md): request inspector, context editing and compaction strategies.
- [Configure your setup](manual/settings.md): `/settings`, saved defaults and presets, tool definitions and cost estimates, environment variables.
- [System prompt, skills and templates](manual/prompts.md): skill discovery and loading, prompt templates, `/resources`, replacing or extending the system prompt.
- [Work and resume](manual/sessions.md): sessions, names, `--continue` and resume, history tree, export, session files, attachments, your own shell commands.
- [Tools and safety](manual/tools.md): built-in tools, `edit` and `bash` behaviour, images read by `read`, safety and project trust, tool events and result hooks.
- [Sub-agents](manual/subagents.md): the `task` tool, background tasks, child scopes and limits.
- [Models and providers](manual/models.md): provider protocols, provider fields, local OpenAI-compatible servers, WebSocket for Responses, prompt cache keep-alive, local models through llama.cpp.
- [MCP servers](manual/mcp.md): tool refresh, resources, exposure and search, servers registered by extensions, OAuth sign-in.
- [Code mode](manual/codemode.md): scripts over tools, classifier and image models, script storage.
- [Extensions](manual/extensions.md): loading and discovery, commands, providers and virtual models, UI, input and lifecycle hooks, tool renderers, session control, resource discovery.
- [Install packages](manual/packages.md): install, update and remove packages of extensions, skills and templates.
- [Terminal](manual/terminal.md): themes, motion, redraw, Mermaid, code highlighting and links, images, key bindings, terminal setup for tmux and Windows Terminal, color depth, PowerShell on Windows.
- [Drive Clarook over stdio](manual/rpc.md): one-shot output, JSON summary and exit codes; JSONL control of one session from an IDE or another process.
- [Embedded TypeScript SDK](manual/sdk.md): run Clarook inside an application, and the Agent API migration.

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

## License

[MIT](LICENSE)

Adapted summary templates retain their [third-party notices](THIRD_PARTY_NOTICES.md).

Formerly Clari.
