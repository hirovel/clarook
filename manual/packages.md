# Install packages

A package bundles extensions, skills and prompt templates so they can be installed, updated and removed as one unit.

```bash
clarook packages install npm:@example/tools@1.0.0
clarook packages install git:github.com/example/tools@v1
clarook packages install ./local-package
clarook packages list
clarook packages update
clarook packages remove npm:@example/tools
```

Installed packages are declared in `packages` in your config and load at the next session start. A package is an ordinary directory or npm package. Without a manifest, Clarook loads `extensions/` (code files and `name/index.*`), `skills/` and `prompts/`. To choose other paths, add a `clarook` key to `package.json`; entries are relative to the package root and accept `*`, `**`, `?` and `!exclusions`; `./a`, `a/` and `a//b` count as `a` and `a/b`:

```json
{ "name": "my-tools", "clarook": { "extensions": ["./src/extension.mjs"], "prompts": ["./docs/prompts/*.md"] } }
```

An extension entry can be a `.ts` file, also in a package installed from npm; it is compiled when it loads (see [Extensions](extensions.md)).

To load only part of a package, use the object form in config. Omit a type to load all of it, use `[]` for none, patterns to keep matches, `!pattern` to exclude, and `+path` or `-path` for one exact path. A name without wildcards also matches everything below it, so `skills/review` is that skill. Filters see single files and single skills even when the package declares whole directories, and they only narrow what it declares.

```json
{ "packages": [{ "source": "npm:@example/tools", "skills": [], "prompts": ["prompts/checklist.md"] }] }
```

A package is identified by its npm name, its git address without the ref, or its absolute local path, so the same package is not loaded twice. Exact npm versions and git tags or commits are pinned: `update` leaves them alone and moves only branches and version ranges. Local packages are used in place, not copied. Fetching a git package never asks for a user name or passphrase on the terminal: git runs with `GIT_TERMINAL_PROMPT=0`, and ssh in batch mode unless you set `GIT_SSH_COMMAND` yourself. For a private repository, use a git credential helper or an ssh agent.

Packages can run extension code; review one before installing it. npm installs run with `--ignore-scripts`, so package code runs only when loaded as an extension. Clarook never downloads at startup: a declared package that is not installed is skipped with a message naming the install command.

To share packages with everyone working in a project, add `--local` (`-l`): `clarook packages install --local SOURCE` writes the declaration to `./.clarook/packages.json`, and local paths are stored relative to the project. Project packages load only after the project directory is trusted, by the same decision that covers `.clarook/extensions` (see Safety in [Tools](tools.md)): the review in the interface, `--trust`, or `projectTrust` set to `always`. A headless run in an untrusted project skips them and says so. When your config and the project declare the same package, the project entry is used. `clarook packages update` leaves project packages alone until the directory is trusted. Removing one declaration keeps the installed files while the other still declares the package. A package can also carry themes: JSON palettes in its `themes/` directory, or listed under `clarook.themes` in its `package.json`, can be selected by name like your own. A theme of the same name in `~/.clarook/themes` wins. Themes from project-declared packages are not offered, because the theme is chosen before the project is reviewed.

To try a package without declaring it, pass its source to `--extension`: `clarook --extension npm:NAME` or `clarook --extension git:HOST/OWNER/REPO@REF`. The package is kept under `~/.clarook/tmp` and nothing is written to your config. It is checked against its source on every start and on `/reload`; an exact npm version or a git commit already checked out is left alone. With `--offline`, or when the check fails, the cached copy is used. A package tried this way takes precedence over a declared package of the same identity.

After `clarook packages update` moves a package to a higher `version`, the sections of its `CHANGELOG.md` between the old and new version are printed. Headings look like `## [1.2.0]` or `## 1.2.0 - 2026-01-01`. Set `clarook.changelogPath` in the package's `package.json` to read another file, or to `""` to print nothing.
