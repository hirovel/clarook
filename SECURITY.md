# Security policy

## Reporting a vulnerability

Report it privately: open the [Security tab](https://github.com/hirovel/clarook/security/advisories/new) of this repository and choose **Report a vulnerability**. Please do not open a public issue.

Include:

- what an attacker can do, and what they need first;
- steps or a script that reproduce it;
- the output of `clarook --version`, your operating system and the terminal.

Remove API keys and private conversation text. Session files contain prompts, command output and file contents.

Fixes go into the latest release. Older versions are not patched.

## What Clarook protects

Clarook runs on your computer with your permissions. It does not ask before each tool call and it has no sandbox. To limit what the agent can reach, run it in a container; the manual has a [Podman recipe](manual/tools.md).

Clarook does promise the following. A way around one of these is a vulnerability:

- A folder you have not trusted cannot load its extensions, packages, system prompt files, settings, themes or MCP servers, and cannot declare itself trusted.
- A session file from someone else cannot choose code to run or prompt files to read when you resume it.
- Clarook does not write your API keys to session files, logs or exports, and removes them from error messages. The same holds for credentials in an MCP server's `headers`.
- The `headers` you configure for an MCP server are sent only to that server, also when it redirects. Sign-in sends tokens only to that server and to the authorization server it names.
- Git commands that Clarook runs for its own features do not run the repository's hooks or file system monitor.
- Installing a package does not run its install scripts.
- Text from models, files and servers cannot control your terminal through the interface.

## Out of scope

- Commands, edits or requests the model makes, including after it reads instructions planted in a file, a web page or a tool result (prompt injection).
- Extensions, packages and MCP servers that you installed or configured, and anything in a folder you trusted. Trust covers later changes in that folder too.
- Code mode as a sandbox. Its scripts can call the session's tools, including the shell.
- Raw model text printed by `clarook once`.
- Conversation text, command output and file contents in a session file, an export or a shared link. The raw recording of a response keeps what the server sent, even if it repeats a key.
- Other programs running as the same user, or a changed `~/.clarook` folder.
- Vulnerabilities in dependencies that cannot be reached through Clarook.
