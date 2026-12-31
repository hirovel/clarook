# MCP servers

MCP tool refreshes use a complete paginated list. Repeated cursors or more than 100 pages reject the refresh and keep the previous catalog. Sessions sharing a connection publish their tool catalogs independently: a local name conflict keeps only that session’s previous catalog and records its diagnostic there; other sessions still update. Closing a stdio connection also cleans up its local pipes and remaining POSIX process group when the direct server has already exited.

MCP tool-call images are returned as ordered image blocks with their bytes saved in the session log. They go through the same size limits as images from `read` (see [Tool calls in detail](tools.md#tool-calls-in-detail)). Audio and unsupported image formats use saved artifacts; reusing a tool-call ID does not replace an earlier file.

Servers that advertise resources also register `mcp_resource__<server>__list`, `mcp_resource__<server>__templates` and `mcp_resource__<server>__read`. Listing returns one page; pass `nextCursor` unchanged to continue, including an empty string. Templates describe URI patterns; read sends a concrete URI to that server. A resource-only server connects without implementing `tools/list`. Connecting does not list resource inventories or read their contents.

Resource tools are named separately, such as `mcp_resource__docs__read`. `enabledTools` and `disabledTools` continue to filter remote tool names only. Use `/tools` or `tools.disable` for resource tool names. Long or special server names use a stable encoded segment shared by all three operations; use the exact names shown in `/tools`. All generated MCP tool names are limited to 64 characters. Legal short remote names stay unchanged; longer names use the existing stable hash suffix. Disabled-tool rules using old 65–128-character generated names must be updated to the names shown in `/tools`. Remote-name filters (`enabledTools`/`disabledTools`) still match the original server names. Saved history is not rewritten, and child identities retain their original allowed names; a child pinned to a removed long name reports the missing tool instead of silently changing its constraint.

Resource reads preserve the order of text and PNG, JPEG, WebP and GIF images. Other binary content returns a URI, MIME type and byte-count description, not readable file contents. Available raw RPC/output recordings keep the original response; no separate binary artifact is created. Resource subscriptions are not supported. Servers that need OAuth sign in as described in [Sign in to MCP servers with OAuth](#sign-in-to-mcp-servers-with-oauth).

MCP servers support `exposure: "direct" | "deferred" | "codemode" | "hidden"`. The default is `codemode`: permitted tools stay out of direct declarations and are callable through the script tool. `direct` declares them immediately. `deferred` loads definitions through local `tool_search({ query, limit? })` for the next model request; its default limit is 8. `hidden` tools are neither declared, discovered nor callable from scripts. A tool whose input schema has a parameter name that providers reject (characters other than letters, digits, `_`, `.` and `-`, or more than 64 characters, such as `$vectorSearch`) is never declared, because one such definition makes every request fail. Set to `direct`, it falls back to `codemode`, `tool_search` does not load it, and `/mcp` lists it after the server line. For example, add these fields to an existing server declaration:

```json
{
  "exposure": "deferred",
  "toolExposure": { "health": "direct", "delete_*": "hidden" }
}
```

`toolExposure` matches the original remote name. Exact names win; otherwise the first matching `*` pattern wins, followed by server exposure. `?` is literal in these rules. Existing remote allow/deny filters and user tool switches still restrict the directory first. Resource tools inherit their server's exposure. A hidden server can expose selected business tools without exposing its resources. Script calls go through the same `approve` slot, if an extension supplies one, and the child task’s first tool whitelist.

Search uses local BM25 over names, descriptions, schema fields and namespace metadata; it does not execute a discovered tool, call a model or fetch remote schema references. A guessed deferred name in the same response as `tool_search` cannot execute before the next request. `/mcp` and `/inspect tools` distinguish current declarations, discoverable tools and hidden entries; context estimates use only current declarations. Loading adds definitions and may require an extra model round trip, so it does not guarantee faster tasks.

Selections are branch-local facts in the original journal. Restart, session copies and text/native compaction preserve the selected route's choices without relying on summary text or editable search results. Live hiding, withdrawal and server replacement remove active choices; returning deferred tools require discovery again. Restored names that remain absent at the first request are discarded, so late registration does not resurrect them; names of a server that is still connecting are kept until it is ready or has failed. Reload preserves selections for definitions that return in time. Children receive the dispatch-time permitted catalogue, including known unloaded deferred names, and retain their first whitelist; later unknown names do not expand it.

Use `/settings mcp` or the MCP rows in Settings and Ctrl+P to change server exposure or its JSON `toolExposure` map. Changes update the original user/project declaration, preserve other fields and apply to subsequent requests. Project servers can be edited only while the folder is trusted; in an untrusted folder they are not in use and the edit is refused. The same holds for signing in: `/mcp login` and `clarook mcp login` send requests to a project server's address only when the folder is trusted. Extension-owned declarations are read-only. CLI flags `--mcp-exposure 'docs=deferred'` and `--mcp-tool-exposure 'docs={"delete_*":"hidden"}'` override effective fields after source precedence, including later registrations; an overridden field is read-only in the running settings screen. These fields are registered centrally and are not copied into `defaults`.

## Manage servers from the shell

```sh
clarook mcp add files -- npx -y @modelcontextprotocol/server-filesystem .
clarook mcp add search --env 'BRAVE_API_KEY=${BRAVE_API_KEY}' -- npx -y @brave/brave-search-mcp-server
clarook mcp add docs --header 'Authorization: Bearer ${DOCS_TOKEN}' https://mcp.example.com/mcp
clarook mcp list
clarook mcp remove docs
```

`add` writes the server to `mcp.servers` in your config. With `--local` (`-l`), `add` and `remove` use `mcpServers` in `./.mcp.json` instead. Everything after `--` is the command and its arguments. `--env` works for commands and `--header` for URLs; repeat them for more values. Single quotes keep the shell from replacing `${NAME}`, so the file holds the reference and not the key. A name that already exists in that file is refused; remove it first. Set other fields, such as `exposure`, in the file or with `/settings mcp`. `remove` keeps credentials stored by a sign-in and prints how to delete them.

`list` connects to all configured servers at the same time and prints one line for each: `ready` with the number of tools, `failed` with the reason, or `disabled`. It starts the servers' commands and closes them afterwards. Servers from `./.mcp.json` are included only when the folder is trusted; otherwise one line on stderr says they were skipped. In a folder that is not trusted, the servers from your config are started in your home directory: `npx NAME` prefers a program of that name in the current folder's `node_modules`. A session starts them in the session's folder, so in a folder you do not know, set `cwd` for servers written as `npx`. The exit code is 0 when no server failed, 1 when one did, and 2 for wrong usage.

## Add web search

Clarook has `fetch` for a known address and no built-in search. To let the model search the web, declare a search MCP server. Brave publishes one that runs over stdio; get a key from Brave Search, set `BRAVE_API_KEY` in your environment, and add this to `config.json`:

```json
{
  "mcp": {
    "servers": {
      "search": {
        "command": "npx",
        "args": ["-y", "@brave/brave-search-mcp-server", "--transport", "stdio"],
        "env": { "BRAVE_API_KEY": "${BRAVE_API_KEY}" },
        "enabledTools": ["brave_web_search"]
      }
    }
  }
}
```

`${BRAVE_API_KEY}` is read from the environment when the server starts, so the key is not written in the file. `enabledTools` keeps only the web search tool. With the default `codemode` exposure the tool is called through the script tool and adds nothing to the tool definitions; set `"exposure": "direct"` to declare it to the model directly. Other search servers work the same way: a stdio server takes `command`, `args` and `env`; a hosted one takes `url` and, when it needs a key, `headers`. A redirect is followed only within the same address, or from `http` to `https` on the same host; a redirect to another address fails with that address in the reason, and nothing is sent there. `/mcp` shows whether the server connected and which tools it offers.

## Starting servers

All enabled servers connect at the same time in the background, and the session starts right away. What waits, and for whom:

- The first request waits up to 10 seconds for servers with `direct` tools, and for servers whose tools an earlier part of a resumed session had already loaded. The status line shows `Connecting MCP server NAME`; Esc interrupts. A server that takes longer adds its tools to the first request after it is ready.
- A codemode script waits only for the servers it uses, up to one minute: those whose tool names it contains, or, when it looks tools up (`searchTools`, `ALL_TOOLS`, `describeTool`, `describeNamespace`), those it names in quotes, or all of them when it names none. A script that builds a tool name at run time is not recognized; its error lists the servers that are still connecting or failed.
- `tool_search` waits for all servers, up to one minute, and lists the ones that are missing.
- A server with `"required": true` is always waited for, and its failure stops the session from starting.

Whether `codemode` and `tool_search` are declared depends on the configuration, not on which servers have connected, so a server that becomes ready does not change the beginning of the prompt unless it has `direct` tools. `clarook once` prints on stderr the servers that failed or were still connecting when the run ended. A sub-agent waits for its servers before it starts, because its tool list is fixed at that point. `/tools only NAME...` also applies to servers that are still connecting: their other tools are turned off when they arrive, and a tool of such a server can already be named.

A server that is down does not need `/reload`. When a URL server could not be reached at startup, or answered with status 408, 429 or 5xx, Clarook tries again at the start of the next run. The same applies to a command server whose process exited during the session. If that attempt fails, or the restarted process exits again, the next one waits 30 seconds, then 1, 2, 4 and at most 5 minutes; attempts happen only when a run starts. A run waits up to 3 seconds for them; a server that takes longer adds its tools to the first request after it is ready. When a URL server no longer knows the session, for example after it was restarted, Clarook opens a new session, sends the refused request once more and updates the tool list. An error that answers the request itself is reported and never sent again, even if it mentions a session. A call whose connection closes before the answer arrives fails right away with an unknown outcome and is not repeated; so does one that a gateway in front of the server ends with an error of its own.

When a server fails, the reason is one line of up to 300 characters. It is shown, stored in the session, and sent to the model when a script or `tool_search` needed that server. Configured values are replaced with `[redacted]` in it: `env` and `headers`, sign-in tokens, the user, password and query values of the URL, and credentials in the arguments: values after a flag or name such as `--api-key` or `TOKEN=`, URLs with a password, and long strings of letters and digits without separators. Values of up to three characters are not replaced, nor are plain lower-case words and paths of existing files in `env`, `headers` and the query, unless the name says it is a key. The same values are replaced in the error of a failed tool call or resource read, which otherwise keeps its full text. The server's own stderr lines and the raw RPC records are stored in the session file as written.

A project's `.mcp.json` loads under [project trust](tools.md#project-trust), the same decision as `.clarook` extensions: `--trust`, `--no-trust`, a remembered folder or the `projectTrust` setting. With `ask`, the **Project extensions** review lists each server's `command`, `args`, `cwd`, `url`, `env` and `headers` as written in the file, so a reference such as `${AWS_SECRET_ACCESS_KEY}` is visible before you approve: on connection it is replaced with the value from your environment and handed to the command or sent to the remote server. Control characters in the file are shown escaped. The session connects from the copy of the file that the review showed. One-shot, JSON and RPC runs skip the servers of an untrusted folder and continue. Trust is remembered per folder, not per file version: after you trust a folder, later edits to its `.mcp.json` connect without another review. `/trust` opens the same review in a running session.

## Progress and questions from a server

While an MCP tool runs, Clarook shows the progress its server reports under the call, such as `34/120 · Fetching page 34`. Progress is only displayed: it is not saved in the session, not sent to the model, and does not extend `toolTimeoutMs`. Reports that go backwards, belong to another call or arrive after the result are dropped.

A server can also ask you for input during a call. A form opens at the bottom of the screen, in place of the input line, and names the server and the tool that is running. It accepts text, numbers, dates, email addresses, URLs, yes/no and single or multiple choices; `*` marks a required field. A form without fields starts on **Decline**, and Enter does nothing for the first half second after a form opens. A default value with line breaks or invisible characters is not filled in, and a form larger than 64 KB is refused.

| Key | Action |
| --- | --- |
| Enter | Go to the next field; on **Submit** or **Decline**, send that answer |
| Up, Down, Tab | Move between fields |
| Left, Right | Change a choice, or move between the options of a multiple choice |
| Space | Select or clear an option of a multiple choice |
| PgUp, PgDn | Scroll a long message |
| Esc | Cancel the form |

A value that does not fit stays in the form with the reason, and nothing is sent. **Decline** tells the server that you refuse; Esc tells it that you closed the form. The tool then decides how to go on. Esc in a form does not interrupt the turn: press it again on the main screen for that.

- Time spent on a form does not count toward `toolTimeoutMs`.
- Forms open one at a time. A form waits until other dialogs are closed and until you have stopped typing for a second, so it does not take keys meant for your draft. The draft is kept. While another screen is open, one line in the conversation says that a form is waiting.
- Interrupting the turn, losing the connection or switching sessions closes the form. Sub-agents can ask too, and the form says so; a session that is no longer on screen gets the cancel answer.
- Do not enter passwords or API keys: the server receives what you type. Clarook does not save your answers in the session or its logs. If the server repeats an answer in its result, that result is saved and sent to the model like any other.
- Only the terminal interface can show forms. `clarook once`, RPC and the SDK do not announce the ability to servers, and a server that asks anyway gets an error. Requests to open a web page (URL mode) are not supported.

A form is not an approval step for tools: Clarook does not ask before it calls one.

## Register servers from an extension

Extensions can register temporary MCP servers before startup or while the session runs:

```js
export default (ctx) => {
  ctx.registerMcpServer("docs", {
    command: "node",
    args: ["/absolute/path/to/docs-mcp.mjs"],
    cwd: ctx.cwd,
  });
  return {};
};
```

Use `ctx.unregisterMcpServer("docs")` to withdraw it, and `ctx.getMcpServers()` to read independent copies of extension registrations and their sources. The same extension can replace its own name; another extension cannot claim it. Configuration-file declarations take precedence, including disabled or skipped project entries. Registration validates and captures the current config shape synchronously; it does not promise a ready connection. `/mcp` shows Connecting, Ready, Failed or Closed and sources; `/resources` also shows shadowed registrations. Registration and browsing make no model request. The old typed `/inspect mcp` section is removed.

A trusted extension may start its MCP process or network connection without a second dynamic-config review. Registrations stay in this runtime, are rebuilt on reload or restart, and do not write connection definitions or credentials into the session log. Tool exposure follows the same configured rules for file and extension registrations. `/mcp login` cannot sign in to a server that an extension registered; it finds only servers declared in your config or in a trusted project's `.mcp.json`.

Replacing or withdrawing a server retires its old entry points immediately. A captured call that has not been dispatched fails explicitly; an already-sent call keeps its original connection and can finish while another holder retains it. Closing the last reference can produce an unknown tool outcome; no call is redirected or automatically rerun. Opening attempts are cancelled and late results discarded. Connection failures after live registration appear as Failed without restoring the old address; the failure of a `required` server at startup, including a tool name conflict, still rejects candidate preparation; for other servers it shows as Failed.

Children start from their immediate parent's registration snapshot, then run their own extension factory. Subsequent changes stay local. Every dynamic child tool view remains intersected with its first allowed names, including continuation and nested tasks. Idle-tree reload prepares a candidate before replacement; failure keeps the old host, success invalidates old registration methods, and other retained sessions keep their own resources. Cleanup failures retain their connection owner for an explicit retry.

## Sign in to MCP servers with OAuth

Remote MCP servers that use OAuth need no credentials in the config; declare only the address, for example `"mcp": { "servers": { "docs": { "url": "https://mcp.example.com/mcp" } } }`. When such a server rejects a request, the error names the command to run: `/mcp login docs` in the TUI or `clarook mcp login docs` in a shell. Clarook prints the authorization page address, tries to open it, and waits for approval on `http://127.0.0.1:<port>/callback`. If the browser runs on another machine, hand back the address it ends on, with or without `http://`: paste it into the terminal with `clarook mcp login`, or run `/mcp login docs ADDRESS` in the TUI. `/mcp logout docs` or `clarook mcp logout docs` deletes the stored credentials. After a successful `/mcp login`, a server that had failed for missing credentials is connected right away and its tools appear without `/reload`; other servers and extensions are left untouched. While a run is active the connection is left as is. A server that is already connected keeps its connection and uses the new credentials on its next request. A server waiting for sign-in also reconnects by itself at the start of the next run once `clarook mcp login NAME` has completed in another terminal.

Clarook finds the authorization server from the MCP server's protected resource metadata. The `resource` in that metadata must name the configured server: the same scheme, host and port, and a path that equals the configured path or is a parent of it. Otherwise sign-in is refused, because the token would belong to another service. Clarook then registers itself as a public client when the authorization server allows registration, and uses the authorization code flow with PKCE. The issuer in the authorization server's metadata must be the one that was looked up; only a tenant segment written as `{tenantid}`, as Microsoft Entra does for multi-tenant sign-in, may differ. Access tokens are refreshed shortly before they expire and once when the server rejects one. Several Clarook processes take turns, so each refresh token is used once. The tools report that sign-in is required when the authorization server declares the sign-in invalid (`invalid_grant`) or the server asks for additional permission. When a refresh fails for another reason, such as an outage, the call fails with that reason and the stored sign-in is kept. A call waits up to 15 seconds for the token endpoint. A slower refresh goes on in the background for up to 5 minutes, and the next call uses its token; if Clarook exits before the answer arrives, you may have to sign in again. When the authorization server no longer knows the client that Clarook registered (`invalid_client`), the next sign-in registers a new one. The server's configured `headers` are also sent with sign-in requests to the same scheme, host and port, for servers behind a gateway; they are not sent to other addresses. Tokens are stored in `~/.clarook/mcp-auth.json`, readable only by you, keyed by server name and address, and are not written to session logs. OAuth is not used for a server whose config sets an `Authorization` header.

Optional `oauth` fields on the server entry: `clientId` and `clientSecret` for a client you registered yourself (`clientSecret` may use `${ENV_VAR}`), `clientName` to register under another name than `clarook`, `callbackPort` for a fixed redirect port, `scope` when the server does not advertise one, and `authServerMetadataUrl` to name the authorization server's metadata document when discovery finds the wrong one. Authorization and token endpoints must use HTTPS unless they are on the local machine.
