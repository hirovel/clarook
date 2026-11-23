# System prompt, skills and templates

## Skills

The Skills section groups discovery, invocation, automatic range and loading. `/inspect skills` and skill details show prepared body character counts and separate description/body token estimates. These sizes exclude invocation text, arguments and referenced files; use Ctrl+E to inspect current input.

Skills are discovered in `~/.clarook/skills`, `~/.agents/skills` and `~/.claude/skills` for you, and in `.agents/skills` and `.claude/skills` at the project root. By default the model sees one line per skill (name, description, path) in the system prompt and reads a skill's `SKILL.md` when the task matches; you can also invoke one yourself with `/name your request`. Set `prompt.skills.mode` to `manual` to keep the catalog out of requests. Skills mode, source directories, automatic range and loading method are saved for future session preparation; they leave the current document and tools unchanged. A new session or explicit current/defaults rebuild can use the saved settings. History resume keeps its recorded setup. Initial instructions and runtime skills share one discovery result; runtime resources may be discovered again after a restart without rewriting saved instructions. Skills follow the session's tool approval rules; skill metadata does not grant permissions. MCP tools and JavaScript/TypeScript extensions add capabilities or replace strategies.

## Templates and resources

Slash completion, `/help`, and Ctrl+K show the same callable names. Built-in commands take priority over templates, and templates take priority over skills with the same name. Skills hidden by a command remain available to inspect and load by path.

Use `/resources` to review the prepared skills, prompt templates, extensions, providers and MCP server sources, slash-command winners and captured discovery diagnostics. Saved system-instruction sources appear separately, following the current route and context edits; a source label does not verify the file's current contents. Missing source evidence is shown as unknown. The scrollable view uses existing preparation results without scanning files, loading modules, connecting servers or calling the model. It preserves the draft and session history. In history-only views it still shows saved instructions and marks runtime resources as not prepared.

Discovery diagnostics retain their source paths. Duplicate-skill and duplicate-template diagnostics show the selected and skipped files directly. Project templates keep precedence over personal templates; an invalid project template does not hide a valid personal one. Diagnostics belong to the same preparation result as the available skills and templates.

Prompt-template descriptions use YAML frontmatter, including quoted and multiline text and UTF-8 BOM files. The header stays out of the expanded message; body line endings and parameter substitution are preserved. Invalid YAML or an unclosed header produces a diagnostic and skips that template while other templates remain available.

## Replace or extend the system prompt with a file

Save `~/.clarook/SYSTEM.md` to replace the built-in system prompt, or `~/.clarook/APPEND_SYSTEM.md` to add to it. A project can carry its own `.clarook/SYSTEM.md` and `.clarook/APPEND_SYSTEM.md`. The project files are used only after you trust the project directory in the TUI, in the same review that covers project extensions and packages. A trusted project file takes the place of your file of the same name; the two are not combined. `--system-prompt` and `--append-system-prompt`, or the matching defaults in your config, take precedence over both. With `--extension-discovery user` or `off`, an untrusted project's files are skipped without a prompt. When a trusted project's file replaces the file of the same name in `~/.clarook`, `/resources` lists which file is used and which is skipped.

A project can also carry `.clarook/settings.json`, an object shaped like `defaults` in your config, and a `.clarook/themes/` directory. Both come under the same directory review. Once the directory is trusted, the project's settings override your `defaults`; a preset and command-line flags still win. Project themes can be selected by name, after your own themes of the same name. The `/settings` screen names `project settings` as the source of a value that comes from this file. The project layer applies to the directory Clarook was started in.
