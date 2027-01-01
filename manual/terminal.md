# Terminal

## Choose a theme

Set `theme` in `/settings` or in your config. Three themes are built in: `system`, described below, `eagle` (the default), feather gold with sky-blue notices, and `raven`, a deep feather purple with steel-blue notices. While Clarook works, the mark and the sweep on the status line pass through the colors a feather shows as it turns in the light: indigo, steel blue, peacock green and plum for the raven, amber and straw for the eagle. The raven and the eagle share one structure and differ only in those two hues; errors are red and success is green in both. Each of the two has a set for dark terminals and a set for light ones. At startup Clarook asks the terminal for its background color, picks the matching set, and raises the contrast of any color that would be too faint on that background by changing its lightness only. A terminal that does not answer within 100 ms is judged by its `COLORFGBG` value, and treated as dark when that is missing too. The change applies at the next start, or right away with `/reload`, which redraws the transcript in the new colors. The set also switches when the terminal reports a light/dark change while Clarook runs (DEC mode 2031; terminals without it keep the set chosen at startup), and text already on screen is recolored in place. A third built-in theme, `system`, draws with the terminal's own 16 colors instead: magenta accents, red errors, yellow notices, green success, faint secondary text and default-foreground body text; nothing is contrast-adjusted and marks do not animate between shades. `clarook themes` lists every theme with its source (built-in, user, project, package) and marks same-named themes that are shadowed. Built-in names win over files; among files the order is user, trusted project, packages. HTML exports of `system` use a fixed stand-in color table.

For your own colors, save `~/.clarook/themes/NAME.json` and set `theme` to `NAME`. While Clarook runs with that theme, saving the file recolors the screen, including text already on it; a file with a mistake is not applied and one line says why. Themes from a project or a package need `/reload`. Start from a built-in palette and override the roles you want with six-digit hex values:

```json
{ "base": "raven", "colors": { "accent": "#8fb4ff", "brand": "#8fb4ff" } }
```

Roles are named by purpose: `text`, `muted` and `subtle` for three levels of text; `accent` for the interface's own marks (the seal, call and prompt marks, the cursor) and `accentDim` for the seal at the bottom of a breath; `brand` for the product name; `danger` for errors and anything that needs you; `notice` for notices and changes; `success` for added lines. Every role is a foreground color: Clarook paints no backgrounds, so the interface sits on whatever your terminal shows. The built-in themes also leave body text in your terminal's own foreground color; a custom theme that sets `text` colors it explicitly. `base` is `eagle` or `raven`; roles you leave out come from its set for your terminal. An unknown role, a malformed color or an unknown theme name is an error at startup.

`clarook themes` lists the themes. `clarook themes show [NAME]` prints a specimen screen in your terminal with every role and its use, and `clarook themes --html FILE` writes the specimens for dark and light terminals as a web page, which is the quickest way to judge a palette you are editing.

## Choose how much motion you see

While Clarook works, the mark in the header breathes and a light sweeps across the working label, slowly while waiting for the model, faster while the reply arrives, and tinted while tools run. A changed label reveals only the part that changed, the newest characters of a streaming reply appear faint and dry within half a second, and the mark returns to full brightness when the work ends. The `animation` setting chooses how much of this you get: `smooth` (default) redraws the mark and the status line about fifteen times a second, `steady` steps twice a second with none of the other effects, and `off` keeps everything still while the elapsed time still updates. Choose `steady` or `off` over a slow connection or when motion distracts you. The setting applies from the next start.

## See how long things take

While a tool runs, the status line ends with how long it has been running, such as `Tools · bash (1 pending) · 18s`. With several tools at once, it shows the longest.

When a turn took 10 seconds or more, one quiet line follows it: `Done in 42s · 14:05 · 6 requests · ≈$0.031 · 2 files +3 −1 · then 5 commands, last ✓`. The clock time is when the turn ended, with the date if that was not today. A turn you interrupted says `Interrupted after`, a failed request says `Failed after`, and a turn stopped by a limit or by the end of the process says `Stopped after`. Then comes how many files the turn changed and how many lines it added and removed; click the line to open that turn in `/diff`. The last part says how many shell commands the model ran after its last file change, and how the last one ended: `✓` exit code 0, `✗` failed, `?` interrupted, timed out or no result, `left running` when its last step started a process that stayed in the background. `then no commands` means the model ran no command after that change. It says what ran, not that the change is right. If a command itself made the last change and nothing ran after it, this part is left out. Commands you run with `!` and `afterEdit` checks do not count. A turn that changed no files has neither part. Shorter turns get no line. Messages you queue while the turn runs belong to the same line; a background report that wakes the agent later gets its own.

The requests are the main session's, including automatic compaction. The cost uses the same estimate as the status bar and adds a second part for the sub-agents started during the turn, such as `≈$0.031 + sub $0.081`, even when a background one finishes later. `/btw`, goal checks, cache warming and a manual `/compact` are not part of a turn. Without a price or complete usage, the cost is left out. When the line does not fit, the number of requests goes first, then the clock time, then the commands. The line is computed from the session file, so it is the same when you reopen the session.

## Read the screen

The top line names the model, the working directory, and the git branch or worktree. In a narrow terminal the directory is shortened from the left.

`── #3` marks where the third request starts. A model name follows it only when that request used another model than the one before. A tool call is one line. `»` means it is running. When it finishes, the same line changes to `✓` or `✗` and gains the number of output lines and the time, with the output below it. Calls that run at the same time each keep their own line and output.

Older steps fold to one line, such as `≡ #2  bash  grep -rn retry src   1 call · in 762 · out 30 · cache 86%`. The newest three stay open; `foldSteps` changes that number, and `0` never folds. The last answer of each turn is never folded by itself. Shift+PgUp selects a request, and Enter opens or folds it.

Below the input, one line shows what Clarook is doing on the left and the readings on the right: context, cache share of the last request, and cost. Readings that do not fit are left out, the least urgent first. When you choose the readings yourself with `statusWidgets`, none are left out and they continue on more lines.

## Read the context bar

In a terminal wide enough for it, the context figure in the status bar is followed by a bar: `context ~48k/128k ███▊░░░╎░░`. The filled part is the context in use, and the mark `╎` in the bar is where automatic compaction starts. The bar appears once the provider has reported usage. `/pipeline` shows the compaction threshold as a number. After a compaction, its card draws the replaced history and the summary as two bars at the same scale.

## Choose how the screen is redrawn

Clarook writes only the character cells that changed between two frames. A line that contains characters whose width terminals disagree on, such as emoji with a skin tone, is rewritten in full. If text still appears shifted or leaves stray characters, set `redraw` to `rows`: every changed line is rewritten in full, at the cost of more output.

## Draw Mermaid diagrams

A Mermaid code block in a reply is drawn as a diagram made of box-drawing characters. The `mermaid` setting chooses when: `streaming` (default) draws while the reply arrives, `final` draws once it is complete, `off` leaves the code block as written. A diagram wider than the text column, or one the renderer cannot lay out, stays a code block. The setting applies from the next start.

## Code blocks and links in replies

A code block whose fence names a language Clarook knows is colored with the theme's roles: keywords in `accent`, strings in `success`, numbers in `notice`, comments in `subtle`. A block without a language, or in a language Clarook does not know, keeps one color. With `NO_COLOR` nothing is colored. Hidden characters and characters that change the display order are written as code points in code blocks, for example `\u202e`, because code is copied and run. Other reply text is shown as it is.

`/copy` copies the last reply, or one of its code blocks, to the clipboard. With code blocks in the reply it asks which one; `/copy 2` takes the second directly.

In a terminal that supports hyperlinks, a link in a reply can be clicked when its target is a web address, a mail address, a `file:` URL or a file that exists under the session directory. A `:12` or `#L12` line suffix is ignored when looking for the file. Other targets are printed after the link text.

## Show images in the terminal

In terminals with the Kitty graphics protocol or the iTerm2 inline image protocol, images from tool results and from your own messages are drawn in the transcript below their text summary. `inlineImages` chooses the protocol: `auto` (the default) follows what the terminal reports, `kitty` or `iterm2` forces one when a multiplexer hides it, and `off` keeps the text summary only. `imageWidthCells` (default 60) limits the width in terminal columns. Both apply at the next start. Terminals without either protocol show the same text as before. Sub-session views and the inspector show images as text. In terminals with the Kitty graphics protocol, images also appear in the request inspector (event, message and result views) and in the `/tasks` log view, under their text description. They are cropped while scrolling and removed when the viewer closes. iTerm2 keeps the text description in these two viewers. Images produced inside a sub-agent are drawn in the expanded sub-agent block; folded and tail views keep the one-line description.

## Find earlier text

**In the conversation.** Ctrl+Shift+F opens a search box in fullscreen mode. In a terminal that does not pass that key on, open the palette with Ctrl+P and choose **Find in conversation**.

**In your earlier inputs.** Alt+R (`app.history.search`), or **Search earlier inputs** in the palette, lists what you typed in this folder: this session first, then earlier sessions, newest first, each text once. Every word you type must occur. Enter puts the chosen text into the input, where you can change it before sending. The list is read from the saved session files when you open it; nothing else is stored. The Up arrow goes through the inputs of the current session only.

## Use the mouse

In fullscreen mode the wheel scrolls, and dragging selects and copies. A double click selects a word, a triple click a line. A single click does four things:

- On a folded step (`≡ #3 …`) it opens the step. A click on the heading of an open step (`── #3`) folds it.
- On a line such as `… +42 lines · Ctrl+O` it opens that one result or attached file. A click on the line of the call, or on the first line of your message, folds it again. Ctrl+O still folds or opens everything.
- On text in the input it moves the cursor there.
- On a link, also on the path in the line of a call, it opens the link.

In most terminals, holding Shift while dragging uses the terminal's own selection instead.

## Notifications

Clarook sends a desktop notification when a turn ends, and when it waits for an answer from you. The text says what happened: `finished · 2m 10s`, `failed · 12s` or `interrupted`. The title names the project folder. The terminal's window title shows the same folder, with the running time during a turn.

By default this happens only while the terminal is not focused (`notify`, `unfocused`). Some terminals, and tmux without `set -g focus-events on`, never report focus. Clarook then notifies you after turns longer than 30 seconds. `always` notifies after every turn and `off` never does.

Inside tmux, notifications reach the outer terminal only when tmux lets them through: add `set -g allow-passthrough on` to `~/.tmux.conf`. Without it you still get the terminal bell.

## Suspend to the shell

Press Ctrl+Z to return to the shell with Clarook stopped in the background; run `fg` to bring it back. Clarook restores the terminal before it stops and redraws the screen when it resumes. A `SIGTSTP` sent from outside, such as `kill -TSTP`, does the same. Not available on Windows, where the action has no key. The key is `app.suspend`.

When you exit, the whole conversation is printed to the normal screen, so you can still scroll through it in the terminal.

Closing the terminal window sends `SIGHUP`. Clarook then shuts down as it does on `SIGTERM`: the session is saved, extensions get `session_shutdown`, and the exit code is 129. When the terminal goes away without a signal, so that its input ends or reading or writing it fails, Clarook does the same.

After a lost terminal or a crash (exit code 70), the next start of the interface shows one line with the time, the reason and the `clarook --resume` command for that session. It is shown once. The record is `crashes.json` in the Clarook home directory: the last five exits within seven days, each with the time, the kind, the first line of the error message, the session file path and the version. It holds no prompts, replies or file contents, and the parts of the reason that look like a key, a token or a password in a URL are masked. `clarook once` and RPC mode neither record nor show it; their exit code and stderr already go to the caller.

## Report status to the terminal

A terminal that supports the Program Status Protocol (OSC 7501) can show what each tab is doing. Clarook asks once at startup and reports only if the terminal answers:

| State | When | Text |
|---|---|---|
| `idle` | nothing is running, or you stopped the turn | session name |
| `working` | a turn, a `!` command or a compaction is running | session name |
| `blocked` | a page or form waits for you: `permission` for project trust, `auth` for a login, `question` for the rest | title of the page |
| `done` | the turn ended | session name |
| `error` | the turn failed, or Clarook crashed | first line of the error |

Your prompts and the replies are not reported. An unnamed session reports no text. The status is removed while Clarook is suspended or an external editor is open, and when you quit; after a crash `error` stays.

A terminal that supports the Program Resume Protocol (OSC 7577) sets `OSC7577_TOKEN`. Clarook then gives it the command that reopens the session, `clarook --resume` with the absolute path of the session file, and the working directory. The terminal can run it after a restart. The command follows the session you switch to and is withdrawn when you quit. It stays when the terminal window is closed or Clarook gets `SIGTERM`. A session kept only in memory is not reported. Other startup flags are not part of the command. The interface removes the token from its environment at startup, so commands, MCP servers and extensions cannot read it there.

Inside tmux and screen neither is sent, because all panes share one outer terminal.

## Rebind keys

Application keys are named actions. `/help keys` lists every action with its current keys. To change one, add a `keybindings` map to your config:

```json
{ "keybindings": { "app.inspector": "ctrl+y", "app.clipboard.pasteImage": ["alt+v"], "app.images": [] } }
```

Keys inside the inspector, the context workbench, the task panel, the session picker, settings and other dialogs are named actions too (`app.inspector.*`, `app.tasks.*`, `app.session.*`, `app.settings.search`, `app.list.*`, `app.view.*`, `app.diff.*`); list navigation follows `tui.select.*`. An action that only works inside one screen may share a key with a main-screen action, but not with quit, save, palette, inspector or context.

A value replaces the default for that action. A list binds several keys and an empty list disables the action. Write keys as `modifier+key` with `ctrl`, `shift`, `alt` or `super`, for example `ctrl+shift+x`, `alt+enter`, `shift+pageUp` or `f5`. The editor's own `tui.*` actions, such as `tui.editor.undo` or `tui.input.newLine`, use the same map. Hints on screen follow your bindings; setting notes and `--help` text name the default keys.

Clarook checks the map at startup and exits with a message when an action id is unknown, a key is malformed, two application actions share a key, or `app.quit` or `app.interrupt` has no key. Changes apply at the next start, or right away with `/reload`; if the map is invalid on reload, the current keys stay and a note says why. Keys inside menus, the inspector and the context workbench that have no `app.*` or `tui.*` action are fixed.

The command palette `app.palette` opens with Ctrl+P. In the main input, Ctrl+K deletes to the end of the line and Ctrl+E moves to the end of the line, as in other editors; the context workbench `app.context` opens with Alt+E. In fullscreen mode, Home and End move within the line while the input holds text, and scroll the conversation to its top or bottom when the input is empty. Keys you bind to `tui.altScreen.top` or `tui.altScreen.bottom` yourself always scroll. Ctrl+L opens the model picker (`app.model.select`). `app.model.cycleForward` and `app.model.cycleBackward` switch models without a list and have no default key (see [Models](models.md)). Alt+T cycles the effort level: auto, then each level the model declares, then auto again (`app.thinking.cycle`). Ctrl+X copies the last reply to the clipboard (`app.message.copy`). Alt+Up brings queued and paused messages back into the input, ahead of your draft (`app.message.dequeue`).

Ctrl+C (`app.quit`) clears the input when it holds text or images, also while a turn runs; the turn goes on. Undo brings the text, pasted blocks and images back. While the transcript search is open, Ctrl+C closes the search and leaves the draft alone. With an empty input, Ctrl+C asks before exiting; press it again or choose **Exit** to leave. To exit and keep an unsent draft, open the palette with Ctrl+P and choose `/quit`; `clarook -c` brings the session and its draft back.

Tab characters in pasted text become four spaces. To send text with its tabs, attach the file with `@path`.

On Windows and in WSL some defaults differ, because Windows Terminal keeps Alt+Enter for full screen: a follow-up is queued with Ctrl+Q, Alt+Q brings queued messages back, and undo is Ctrl+Z on Windows and Alt+Z in WSL. Elsewhere undo is Ctrl+-. Clarook takes WSL from `WSL_DISTRO_NAME`, `WSL_INTEROP` or `WSLENV`, or from a kernel version that names Microsoft or WSL. `/help keys` shows the keys in effect.

Built-in commands complete their arguments as you type: `/model`, `/login`, `/session`, `/inspect`, and `/set` with the setting name and then its value.

## Set up the terminal

Some keys reach Clarook only when the terminal reports modified keys. At startup Clarook asks for the Kitty keyboard protocol; when the terminal does not offer it, Clarook turns on xterm's `modifyOtherKeys` instead. Without either, Shift+Enter arrives as Enter and Ctrl+Shift combinations such as Ctrl+Shift+F (transcript search in fullscreen mode) arrive as plain Ctrl keys or not at all.

These keys work in any terminal: Ctrl+J inserts a new line, End or Ctrl+E moves to the end of the line, and Alt combinations arrive as Escape followed by the key. On macOS, set the terminal's Option key to act as Meta (Terminal) or Esc+ (iTerm2), otherwise Alt+E, Alt+T, Alt+R and Alt+Enter do not reach Clarook.

Inside tmux, Clarook gets modified keys only when tmux forwards them. tmux 3.2 or newer does so with these lines in `~/.tmux.conf`:

```tmux
set -s extended-keys on
set -as terminal-features 'xterm*:extkeys'
```

Restart the tmux server after adding them. Clarook reads both the `modifyOtherKeys` form and the CSI u form, so `extended-keys-format csi-u` in tmux 3.5 works as well.

In Windows Terminal, if Shift+Enter still sends the message, add this action to the `actions` list in its `settings.json`; Clarook reads `ESC [13;2u` as Shift+Enter:

```json
{ "command": { "action": "sendInput", "input": "\u001b[13;2u" }, "keys": "shift+enter" }
```

Clarook draws 24-bit color when the terminal says it supports it: `COLORTERM` is `truecolor` or `24bit`, `TERM` ends in `-direct`, or the terminal is one Clarook recognizes (kitty, Ghostty, WezTerm, Warp, iTerm2, Windows Terminal, VS Code, Alacritty, JetBrains terminals, and every terminal on Windows). Otherwise each color is drawn as the nearest of the 256 standard terminal colors, so a theme looks slightly coarser. Inside tmux only `COLORTERM` and a `-direct` `TERM` count. Inside GNU screen only a `TERM` ending in `-direct` counts, because screen drops 24-bit color unless its truecolor option is on. To get 24-bit color in a terminal that supports it but does not say so, set `COLORTERM=truecolor` before starting Clarook. The `system` theme uses the terminal's own 16 colors and is not affected. `clarook themes show` draws with the same color depth as the interface.

## Use PowerShell on Windows

On native Windows the built-in `bash` tool runs Git Bash. Clarook looks for it in `%ProgramFiles%` and `%ProgramFiles(x86)%`, then asks the `git` on `PATH` where Git for Windows is installed, then takes the first `bash.exe` on `PATH` that is not the WSL launcher under `System32` or `WindowsApps`. Set `CLAROOK_SHELL` to a bash executable to choose one yourself. The result is kept until that file disappears. Set `"powershell": true` under `defaults` to also offer a `powershell` tool, for tasks that depend on PowerShell modules or Windows-native commands. Add `"tools": { "disable": ["bash"] }` to leave the model only PowerShell. Your own `!command` lines keep using Bash.

Clarook looks for `pwsh.exe` on `PATH`, then `%ProgramFiles%\PowerShell\7\pwsh.exe`, then `powershell.exe` on `PATH`, then Windows PowerShell under `%SystemRoot%`. Set `CLAROOK_POWERSHELL` to use another executable. Each call starts a new process with `-NoProfile -NonInteractive -ExecutionPolicy Bypass` and UTF-8 output; an execution policy enforced by an administrator still applies. On other systems the setting offers the tool only when `CLAROOK_POWERSHELL` names an executable, such as a `pwsh` installed there; without it the setting has no effect. A change takes effect at the next start.
