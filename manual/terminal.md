# Terminal

## Choose a theme

Set `theme` in `/settings` or in your config. Two themes are built in: `eagle` (the default), feather gold with sky-blue notices, and `raven`, a deep feather purple with steel-blue notices. While Clarook works, the mark and the sweep on the status line pass through the colors a feather shows as it turns in the light: indigo, steel blue, peacock green and plum for the raven, amber and straw for the eagle. They share one structure and differ only in those two hues; errors are red and success is green in both. Each theme has a set for dark terminals and a set for light ones. At startup Clarook asks the terminal for its background color, picks the matching set, and raises the contrast of any color that would be too faint on that background by changing its lightness only. A terminal that does not answer within 100 ms is judged by its `COLORFGBG` value, and treated as dark when that is missing too. The change applies at the next start, or right away with `/reload`, which redraws the transcript in the new colors. The set also switches when the terminal reports a light/dark change while Clarook runs (DEC mode 2031; terminals without it keep the set chosen at startup), and text already on screen is recolored in place. A third built-in theme, `system`, draws with the terminal's own 16 colors instead: magenta accents, red errors, yellow notices, green success, faint secondary text and default-foreground body text; nothing is contrast-adjusted and marks do not animate between shades. `clarook themes` lists every theme with its source (built-in, user, project, package) and marks same-named themes that are shadowed. Built-in names win over files; among files the order is user, trusted project, packages. HTML exports of `system` use a fixed stand-in color table.

For your own colors, save `~/.clarook/themes/NAME.json` and set `theme` to `NAME`. Start from a built-in palette and override the roles you want with six-digit hex values:

```json
{ "base": "raven", "colors": { "accent": "#8fb4ff", "brand": "#8fb4ff" } }
```

Roles are named by purpose: `text`, `muted` and `subtle` for three levels of text; `accent` for the interface's own marks (the seal, call and prompt marks, the cursor) and `accentDim` for the seal at the bottom of a breath; `brand` for the product name; `danger` for errors and anything that needs you; `notice` for notices and changes; `success` for added lines. Every role is a foreground color: Clarook paints no backgrounds, so the interface sits on whatever your terminal shows. The built-in themes also leave body text in your terminal's own foreground color; a custom theme that sets `text` colors it explicitly. `base` is `eagle` or `raven`; roles you leave out come from its set for your terminal. An unknown role, a malformed color or an unknown theme name is an error at startup.

`clarook themes` lists the themes. `clarook themes show [NAME]` prints a specimen screen in your terminal with every role and its use, and `clarook themes --html FILE` writes the specimens for dark and light terminals as a web page, which is the quickest way to judge a palette you are editing.

## Choose how much motion you see

While Clarook works, the mark in the header breathes and a light sweeps across the working label, slowly while waiting for the model, faster while the reply arrives, and tinted while tools run. A changed label reveals only the part that changed, the newest characters of a streaming reply appear faint and dry within half a second, and the mark returns to full brightness when the work ends. The `animation` setting chooses how much of this you get: `smooth` (default) redraws the mark and the status line about fifteen times a second, `steady` steps twice a second with none of the other effects, and `off` keeps everything still while the elapsed time still updates. Choose `steady` or `off` over a slow connection or when motion distracts you. The setting applies from the next start.

## Choose how the screen is redrawn

Clarook writes only the character cells that changed between two frames. A line that contains characters whose width terminals disagree on, such as emoji with a skin tone, is rewritten in full. If text still appears shifted or leaves stray characters, set `redraw` to `rows`: every changed line is rewritten in full, at the cost of more output.

## Draw Mermaid diagrams

A Mermaid code block in a reply is drawn as a diagram made of box-drawing characters. The `mermaid` setting chooses when: `streaming` (default) draws while the reply arrives, `final` draws once it is complete, `off` leaves the code block as written. A diagram wider than the text column, or one the renderer cannot lay out, stays a code block. The setting applies from the next start.

## Show images in the terminal

In terminals with the Kitty graphics protocol or the iTerm2 inline image protocol, images from tool results and from your own messages are drawn in the transcript below their text summary. `inlineImages` chooses the protocol: `auto` (the default) follows what the terminal reports, `kitty` or `iterm2` forces one when a multiplexer hides it, and `off` keeps the text summary only. `imageWidthCells` (default 60) limits the width in terminal columns. Both apply at the next start. Terminals without either protocol show the same text as before. Sub-session views and the inspector show images as text. In terminals with the Kitty graphics protocol, images also appear in the request inspector (event, message and result views) and in the `/tasks` log view, under their text description. They are cropped while scrolling and removed when the viewer closes. iTerm2 keeps the text description in these two viewers. Images produced inside a sub-agent are drawn in the expanded sub-agent block; folded and tail views keep the one-line description.

## Suspend to the shell

Press Ctrl+Z to return to the shell with Clarook stopped in the background; run `fg` to bring it back. Clarook restores the terminal before it stops and redraws the screen when it resumes. A `SIGTSTP` sent from outside, such as `kill -TSTP`, does the same. Not available on Windows. The key is `app.suspend`.

## Rebind keys

Application keys are named actions. `/help keys` lists every action with its current keys. To change one, add a `keybindings` map to your config: Keys inside the inspector, the context workbench, the task panel, the session picker, settings and other dialogs are named actions too (`app.inspector.*`, `app.tasks.*`, `app.session.*`, `app.settings.search`, `app.list.*`, `app.view.*`); list navigation follows `tui.select.*`. An action that only works inside one screen may share a key with a main-screen action, but not with quit, save, palette, inspector or context. `/help keys` lists every action with its current keys.

```json
{ "keybindings": { "app.inspector": "ctrl+y", "app.clipboard.pasteImage": ["alt+v"], "app.images": [] } }
```

A value replaces the default for that action. A list binds several keys and an empty list disables the action. Write keys as `modifier+key` with `ctrl`, `shift`, `alt` or `super`, for example `ctrl+shift+x`, `alt+enter`, `shift+pageUp` or `f5`. The editor's own `tui.*` actions, such as `tui.editor.undo` or `tui.input.newLine`, use the same map. Hints on screen follow your bindings; setting notes and `--help` text name the default keys.

Clarook checks the map at startup and exits with a message when an action id is unknown, a key is malformed, two application actions share a key, or `app.quit` or `app.interrupt` has no key. Changes apply at the next start, or right away with `/reload`; if the map is invalid on reload, the current keys stay and a note says why. Keys inside menus, the inspector and the context workbench that have no `app.*` or `tui.*` action are fixed.

The command palette `app.palette` opens with Ctrl+P, and Ctrl+K deletes to the end of the line (`tui.editor.deleteToLineEnd`). In the main input, the application key `app.context` (Ctrl+E) is checked before the editor, so the editor's `tui.editor.cursorLineEnd` (Ctrl+E) only works in text dialogs such as message editing. In the main input, use End for line end, or rebind one side.

## Use PowerShell on Windows

On native Windows the built-in `bash` tool runs Git Bash. Set `"powershell": true` under `defaults` to also offer a `powershell` tool, for tasks that depend on PowerShell modules or Windows-native commands. Add `"tools": { "disable": ["bash"] }` to leave the model only PowerShell. Your own `!command` lines keep using Bash.

Clarook looks for `pwsh.exe` on `PATH`, then `%ProgramFiles%\PowerShell\7\pwsh.exe`, then `powershell.exe` on `PATH`, then Windows PowerShell under `%SystemRoot%`. Set `CLAROOK_POWERSHELL` to use another executable. Each call starts a new process with `-NoProfile -NonInteractive -ExecutionPolicy Bypass` and UTF-8 output; an execution policy enforced by an administrator still applies. The setting is ignored on other systems and takes effect at the next start.
