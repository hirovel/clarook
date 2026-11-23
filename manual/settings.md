# Configure your setup

`/settings` separates the current session from saved defaults. Select tools and automatic skills, configure skill directories, model effort and context strategies. Preview status-bar layouts and toggle individual components. Save and load named presets.

Keep tool definitions stable within a conversation when possible. Put task-specific preferences in messages; edit tool descriptions when you want to change their general guidance. Definition changes may reduce prompt cache reuse. MCP refreshes preserve the relative order of existing tools while applying updated definitions and executors.

Optional cost estimates cover the main session only, excluding child sessions. They use reported tokens and configured or catalog rates and are not a bill. Model calls record returned usage independently of their replies, including known usage returned with failures. Costs use the requesting model and count each request once. Session totals include any usage facts copied with inherited history; parent and child totals cannot be added together as a whole-task bill. One-shot JSON and event-stream summaries report only the current invocation, including when resuming a session.
