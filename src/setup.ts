// Agent 组成的说明数据。终端与未来客户端共用;不执行策略,不保存另一份运行状态。
import type { Preset } from "./config.js";
import { fmtUsd } from "./cost.js";
import {
  getSetting,
  isPathSetting,
  MCP_EXPOSURE_LABELS,
  type McpExposure,
  PRESET_SETTINGS,
  SETTING_GROUPS,
  type SettingDef,
  setSetting,
} from "./settings.js";
import { STATUS_STYLES } from "./status-bar.js";

export type SetupSection = {
  id: string;
  title: string;
  description: string;
  keys: readonly string[];
  action?: { label: string; command: string };
};

export const SETUP_SECTIONS: readonly SetupSection[] = SETTING_GROUPS.map((group) => ({
  ...group,
  keys: PRESET_SETTINGS.filter((def) => def.group === group.id).map((def) => def.key),
}));

type Guide = { title: string; effect: string; reason: string; example?: string };
export const SETUP_GUIDE: Readonly<Record<string, Guide>> = {
  "codemode.availability": {
    title: "Code execution",
    effect:
      "Auto enables code when allowed tools request code-mode exposure. On always enables it. Off leaves it unavailable. Changes apply on the next start.",
    reason:
      "Scripts call the same tools as the model. The worker has no direct filesystem, network, provider, or credential access.",
  },
  "codemode.mode": {
    title: "Code tool declarations",
    effect:
      "On keeps direct tools alongside code. Only routes ordinary tools through code while keeping model-only entry tools.",
    reason:
      "Only reduces direct tool declarations. It does not expand the tools available to scripts.",
  },
  "codemode.store": {
    title: "Code saved data",
    effect:
      "Branch preserves successful store/load JSON across scripts, compaction and restart on the selected route. Ephemeral keeps data within one script. Applies on the next start.",
    reason:
      "Saved changes use the original session journal. Concurrent scripts read separate snapshots; the last committed change wins for the same key. This is not transactional storage.",
  },
  "codemode.memoryLimitMiB": {
    title: "Code worker memory",
    effect: "Caps each worker's QuickJS heap in MiB. Applies on the next start.",
    reason: "Bounds script memory while host tools keep their own resource limits.",
  },
  "codemode.timeoutMs": {
    title: "Code deadline",
    effect:
      "Sets the default script deadline in milliseconds. Zero allows unlimited execution time. A script may set a deadline; a configured finite limit remains the cap.",
    reason: "A finite deadline bounds work. Cancellation also stops CPU execution in the worker.",
  },
  "codemode.maxWorkers": {
    title: "Concurrent code workers",
    effect:
      "Caps simultaneous code workers across the process. Additional runs wait for a slot. Applies on the next start.",
    reason: "A shared cap bounds CPU and memory use across main and child sessions.",
  },
  "codemode.queueTimeoutMs": {
    title: "Code worker queue timeout",
    effect: "Bounds the wait for a worker slot in milliseconds. Applies on the next start.",
    reason: "Stops a queued run from waiting indefinitely when workers remain occupied.",
  },
  "codemode.maxOutputTokens": {
    title: "Code output budget",
    effect:
      "Sets the default token budget for explicit script output. Scripts can request a different output budget.",
    reason:
      "Tools return complete runtime values to scripts. Explicit output determines what reaches model context.",
  },
  "codemode.inlineBudget": {
    title: "Inline code tool declarations",
    effect:
      "Sets the estimated token budget for tool declarations in the code description. Other tools remain discoverable.",
    reason:
      "A smaller declaration keeps model requests compact while preserving runtime discovery.",
  },
  projectTrust: {
    title: "Project resources",
    effect:
      "Decides what happens when a folder has .clarook extensions, packages, SYSTEM.md, settings.json, themes or a .mcp.json and you have not trusted it before. Ask shows a question in the interface and skips them in once, JSON and RPC runs. Always loads them. Never skips them. --trust and --no-trust decide for one run. Applies on the next start.",
    reason:
      "Project resources run code, start MCP servers or change instructions with your permissions. A project's own settings.json cannot set this; only your config, a preset or the command line can.",
  },
  systemPromptFile: {
    title: "System prompt file",
    effect:
      "Replaces the built-in role and rules with this file. AGENTS.md and CLAUDE.md instructions, memory and skills are still sent; Prompt sections chooses them. SYSTEM.md files are not read then. A relative path starts at the session folder.",
    reason: "Leave it unset unless you maintain a role and rules of your own.",
    example: "/home/me/prompts/system.md",
  },
  appendSystemPromptFile: {
    title: "Appended prompt file",
    effect:
      "Adds the text of this file to the system prompt. APPEND_SYSTEM.md files are not read then. A relative path starts at the session folder.",
    reason: "Use it to add standing rules and keep the built-in prompt.",
    example: "/home/me/prompts/rules.md",
  },
  extensions: {
    title: "Extension modules",
    effect:
      "Loads these modules at start, in this order, after automatic extensions. An --extension flag replaces the list. A relative path starts at the session folder.",
    reason:
      "Modules in an extensions folder load on their own; list only the ones that live elsewhere. An extension runs with your user's permissions.",
    example: '["/home/me/tools/review.mjs", "./dev/note.ts"]',
  },
  extensionDiscovery: {
    title: "Automatic extensions",
    effect:
      "Selects personal and project extensions, personal extensions only, or no automatic extensions for future session preparation. Explicitly selected modules remain enabled.",
    reason:
      "Project modules load only when the exact session directory is trusted (see Project resources). Remembered trust permits future versions in that directory; a parent directory's trust is not inherited.",
  },
  parts: {
    title: "Swappable parts",
    effect:
      "Chooses which implementation fills a slot such as approve or steering: builtin, or one extension that provides the slot. A slot left unset uses the last loaded extension, and the steering, execution and maxSteps settings still override it as before. Choose parts in /pipeline.",
    reason:
      "Two extensions can provide the same slot. Naming the part keeps the choice visible and recorded. When a chosen part is not loaded, sending fails before any request instead of falling back.",
    example: "approve=guard.mjs steering=builtin",
  },
  extensionOptions: {
    title: "Extension flag defaults",
    effect:
      "Stores boolean and string flag values under each extension module path. Command-line flags override configured values; a declaration default applies when neither is set. Changes apply on the next start.",
    reason:
      "Keeping values with their extension source prevents one extension from reading another extension's options. Loaded declarations validate flag names and types before the factory runs.",
    example: '{"./extension.mjs":{"enabled":false,"label":"review"}}',
  },
  lifecycleErrorPolicy: {
    title: "Session operation check errors",
    effect:
      "Continue reports a failed before-operation handler and runs the remaining checks. Stop rejects the operation on an error. An explicit veto, cancellation or an inactive session always stops.",
    reason:
      "Continue keeps an optional check failure from blocking navigation. Choose Stop when every check must succeed. Each operation keeps its starting policy.",
  },
  inputErrorPolicy: {
    title: "Input handler errors",
    effect:
      "Stop keeps the unsent draft. Continue reports a failed handler and runs the remaining handlers with the last successful text. Cancellation or an inactive session always stops preparation.",
    reason: "Stop is the default. Each preparation keeps the policy selected when it started.",
  },
  saveInputs: {
    title: "Save unsent inputs",
    effect:
      "Keeps the latest draft and pending messages beside the session. Restoring never sends them. Turning this off removes the saved snapshot; inputs remain in this process.",
    reason: "Keep work across switches and restarts. Turn off to keep unsent text only in memory.",
  },
  sessionSync: {
    title: "Sync the session file",
    effect:
      "Every event is handed to the operating system as it is recorded, so a killed or crashed process loses nothing at any level. full also forces the file to disk before each request and before each tool runs. turn forces it when a turn ends and once a second in between. off never forces it.",
    reason:
      "turn is the default: after a power loss or system crash about the last second can be missing, and a tool that had just run may not be in the session. Choose full when that matters more than speed on a slow disk.",
  },
  mcpReconnect: {
    title: "Reconnect MCP servers",
    effect: "Listed servers get a new connection at the next session switch.",
    reason:
      "Reuse avoids startup delays. Reconnect when a server should not keep connection state across sessions.",
  },
  model: {
    title: "Model",
    effect:
      "Selects a configured provider/model. Current-session changes wait until the agent is idle. Saved defaults apply on the next start.",
    reason:
      "Use your configured default model as the starting point. Capabilities and tradeoffs differ by model; switch here to compare on your work.",
  },
  effort: {
    title: "Reasoning effort",
    effect:
      "Requests a reasoning level for ordinary turns and built-in summary calls. Unset follows provider settings. Supported levels depend on the model.",
    reason:
      "Leave effort unset to use the model's default. More effort can cost more time and tokens; quality must be compared on your tasks.",
  },
  modelCycle: {
    title: "Models to cycle through",
    effect:
      "Limits the models that the cycle keys and the RPC cycle_model command rotate through. An entry is provider/model, a bare name, or a pattern with * and ?. A :high style suffix also sets the effort when that model's turn comes. Models without an API key are skipped.",
    reason:
      "The empty list cycles through every configured model. The keys are unbound: bind app.model.cycleForward and app.model.cycleBackward under keybindings in the config.",
    example: "anthropic/* openai/gpt-5.5:high",
  },
  "prompt.sections": {
    title: "Prompt sections",
    effect:
      "Selects the sections assembled at startup. Inspect current context to edit the prompt already in this session.",
    reason:
      "Include the available sections so project instructions and discovered skills are visible. Memory still needs its own switch.",
  },
  "prompt.instructionsAs": {
    title: "Instruction placement",
    effect:
      "Places project instructions and memory in the system prompt or the first user message at startup.",
    reason:
      "System placement keeps persistent instructions together. Choose user placement when your model or workflow needs it.",
  },
  "prompt.memory": {
    title: "Cross-session memory",
    effect: "Loads the memory section of AGENTS.md and offers the remember tool at startup.",
    reason:
      "Off until you choose to carry model-written notes between sessions. Existing project instructions are still read.",
  },
  "prompt.claudeInstructions": {
    title: "Claude Code user instructions",
    effect:
      "Reads ~/.claude/CLAUDE.md at startup and adds it to the instructions section, before ~/.clarook/AGENTS.md. @path lines stay as text.",
    reason:
      "On by default: the file holds instructions you wrote for a coding agent, and a project CLAUDE.md is already read. Turn off when that file only fits Claude Code.",
  },
  "prompt.claudeCommands": {
    title: "Claude Code commands",
    effect:
      "Offers ~/.claude/commands and the project's .claude/commands as /name templates; subdirectories become dir:name. Shell lines and @file references are not run or attached.",
    reason:
      "On by default: commands only run when you type them. Clarook templates with the same name take precedence.",
  },
  "prompt.skills.mode": {
    title: "Skill invocation",
    effect:
      "Manual: /name sends instructions and your request as a user message. Auto: offers a catalog in the system prompt (read) or the skill tool definition (tool).",
    reason:
      "Auto is the default: the model sees one line per skill and loads a skill when the task matches. Manual keeps requests smaller and choices explicit. This is not a file access restriction.",
    example:
      "Manual: /review check this patch. Auto: ask to review the patch; the model decides whether to load review.",
  },
  "prompt.skills.sources": {
    title: "Skill discovery",
    effect:
      "Choose which directories are scanned for manual commands and automatic catalogs. Add or remove custom directories. Direct <name>/SKILL.md only; first name wins.",
    reason:
      "Keep useful defaults, or exclude directories you do not want discovered. This does not restrict the read tool or remove instructions already loaded in history.",
    example:
      "user-clarook follows CLAROOK_HOME; project sources follow the project root. Custom relative paths start at the project root; ~/ starts at the parent of CLAROOK_HOME (normally the user home).",
  },
  "prompt.skills.include": {
    title: "Automatic skill range",
    effect:
      "All includes skills discovered on future starts. Unchecking an item saves specific names. This range is inactive in Manual mode.",
    reason:
      "All needs less maintenance. A smaller range uses less context. Skills marked manual-only remain manual.",
    example:
      '"include": "all" follows new installations. "include": ["review", "research"] fixes the offered names. [] offers none.',
  },
  "prompt.skills.load": {
    example:
      "Read: system lists review, its description and SKILL.md path; read returns the file. Tool: the skill definition lists review and its description; skill(name=review) returns the instructions.",
    title: "Skill loading",
    effect:
      "Read puts names, descriptions and paths in the system prompt's Skills section. Tool puts names and descriptions in the skill tool definition. Instructions enter context only when loaded, as a tool result.",
    reason:
      "Read uses the existing file tool. The dedicated tool is an alternative when you want a distinct skill call.",
  },
  "tools.disable": {
    title: "Available tools",
    effect:
      "Enabled tools are offered to the model. Disabling a tool removes its definition from future turns.",
    reason:
      "Keep the loaded tools available. Disable capabilities you do not want the model to use or spend context describing.",
  },
  afterEdit: {
    title: "Check after each edit",
    effect:
      "Runs your command after each write or edit; {file} is the changed file. A failing exit code appends the start of its output to the tool result. A passing run changes nothing.",
    reason:
      "Unset by default: the right command depends on the project, and it runs once per edit, so it has to be fast.",
  },
  shellOutput: {
    title: "Command output limit",
    effect:
      "How many KiB the model gets from the end of a bash, powershell or ! command's output. The full output stays in a file the model can search. At most 2,000 lines are kept either way.",
    reason:
      "50 KiB keeps most test and build output whole. Output stays in the conversation and is sent again with every request, so a smaller limit costs less; the model may then need an extra step to look in the file. /inspect usage estimates the difference for the current session.",
    example: "16",
  },
  toolPrompts: {
    title: "Tool descriptions",
    effect:
      "Brief sends the core description; explain adds guidance; rules adds explicit behavioral rules.",
    reason:
      "Explain balances instructions with definition size. This is a starting point, not a measured optimum for every model.",
  },
  plan: {
    title: "Plan tool",
    effect:
      "Lets the model write a checklist. Making the tool available does not force the model to plan.",
    reason:
      "A visible checklist helps you follow longer work. Off by default to keep the tool list short; turn it on for long tasks.",
  },
  searchTools: {
    title: "Search tools",
    effect:
      "Offers grep and glob as separate tools. They use the bundled ripgrep, skip build and dependency folders, and cap their output.",
    reason:
      "Off by default: in measured runs models searched through bash and left these tools unused, while their definitions were sent with every request. Turn them on where ripgrep is not installed or bash is disabled.",
  },
  powershell: {
    title: "PowerShell tool",
    effect:
      "Offers a powershell tool beside bash on native Windows. Ignored on other systems. Disable bash under tools.disable to leave only PowerShell.",
    reason:
      "Off initially. Bash covers most work; enable PowerShell when a task depends on PowerShell modules or Windows-native commands.",
  },
  fileHistory: {
    title: "File history",
    effect:
      "Before write or edit changes a file, its earlier contents are compressed into the session's records. /files and /session tree can then put files back; a restore can itself be undone. Changes made by bash, by you, by sub-agents or by other tools are not saved. Nothing reaches the model.",
    reason:
      "On by default: undoing an unwanted edit should not depend on git. Each write keeps one compressed copy, deleted with the session. Turn it off to keep file contents out of the session records.",
  },
  subagent: {
    title: "Delegation",
    effect: "Loads the task tool at startup so the model can delegate to child agents.",
    reason:
      "Off initially. Delegation adds model calls and coordination; enable it when your task benefits from independent work.",
  },
  "subagents.completion": {
    title: "Background completion",
    effect:
      "Continue processes completed background reports when the parent is naturally idle. Notify shows results without starting a parent reply. Stops, step limits, inactive sessions and unrelated routes still block automatic continuation.",
    reason:
      "Continue finishes delegated work without another prompt. Notify gives you control over the next model request and its cost.",
    example:
      "Delegate a review in the background. Continue can summarize the finished review; Notify waits for your next action.",
  },
  "subagents.maxConcurrent": {
    title: "Concurrent child runs",
    effect:
      "Limits active child runs across this session tree, including preparation, cleanup and resumed runs. Full capacity refuses new work. Lowering the limit leaves existing work running.",
    reason:
      "A shared limit bounds parallel model and tool work without adding a waiting queue. Increase it when more independent tasks should run at once.",
    example: "At 4, a fifth child is refused until an existing run has finished cleanup.",
  },
  "subagents.maxSteps": {
    title: "Child step limit",
    effect:
      "Caps model steps in each new child run. A type's limit wins, then this setting, then the parent's limit. Inherit uses the parent's limit, including no limit. Follow-ups keep the first run's limit.",
    reason:
      "Inherit by default. A smaller cap bounds one run but can stop useful work before completion. It does not tune model reasoning, tokens per response, or concurrency.",
    example:
      "With a main limit of 50: inherit gives a new child 50 steps; 20 gives it 20; a type configured for 5 gives it 5. Each explicit follow-up starts a fresh counter with the same saved limit.",
  },
  "subagents.depth": {
    title: "Delegation depth",
    effect:
      "Sets how many child generations a new task tree may have. 1 allows children only; 2 also allows grandchildren. This does not cap the number of siblings or concurrent tasks. Follow-ups keep their original remaining depth; insufficient current depth rejects the follow-up.",
    reason:
      "1 by default. Enable deeper delegation when the work needs it. More generations can add model calls and coordination; depth is not a speed setting.",
    example: "Raising depth from 2 to 3 does not give an existing child an extra generation.",
  },
  compaction: {
    example:
      "An older tool result has 6,000 characters and an exception near the end. Model summary receives the full visible result; Structured summary receives only its first 2,000 characters. Clear removes older result text. Pipeline summarizes only if clearing is not enough. The original log stays complete.",
    title: "Compaction method",
    effect:
      "Native uses the standalone Responses /responses/compact endpoint and retains its complete window. Its total size stays unknown until ordinary usage is available; text templates and generation settings do not control it. Model summary uses one request, keeps the first user message and sends covered visible tool text without an extra prefix limit. Structured summary sends only the first 2,000 characters per old tool result, using separate history/update and active-turn checkpoints with up to two requests; the first user message can be summarized. Clear replaces old tool output with placeholders. Pipeline clears first, then uses Model summary if needed. Original events remain available.",
    reason:
      "Full tool text costs more input tokens and may exceed the model window. A fixed prefix limit saves input but can remove a critical exception before the summarizer sees it. Both summary methods are lossy. Inspect the original and summary to judge what survived.",
  },
  compactionTrigger: {
    title: "Compaction trigger",
    effect:
      "Automatic runs past the threshold. Manual waits for /compact. Remind shows a notice. Overflow recovery can compact in all three modes.",
    reason:
      "Automatic keeps long conversations moving without requiring you to watch the budget. Manual gives you direct timing control.",
  },
  compactionTiming: {
    title: "Automatic check timing",
    effect:
      "Automatic checks always run before requests. The default also checks after a naturally completed turn with no delivered message waiting. Manual and Notify only keep their existing behavior. Cancelled, length-limited and step-limited turns do not start this extra check.",
    reason:
      "Checking after completion prepares the next turn sooner and may add a summary request. A failed summary preserves the completed answer and does not run it again. Choose Before requests only to defer the check until another request.",
  },
  compactionRatio: {
    title: "Early compaction ratio",
    effect:
      "Token usefulness can vary with context length, position and task. Earlier summaries may improve focus, but can lose details, add API calls and rebuild the cache. Quality is not guaranteed.",
    reason:
      "Off by default. Start with 0.8 when enabling, then adjust for your model and tasks. The earlier of this ratio and the context reserve sets the threshold. Manual and Remind retain their timing controls.",
    example:
      "0.8 starts by 800k in a 1M window. In a 128k window with a 32k reserve, the reserve starts earlier at 96k. 0 disables only the ratio; /compact remains available.",
  },
  compactionReserve: {
    title: "Context reserve",
    effect:
      "Reserves tokens before the context limit. This reserve alone never triggers below half the window; an enabled early ratio can trigger sooner. This is an estimate, not a tokenizer guarantee.",
    reason:
      "16,384 tokens by default leave room for output and summarization. Smaller windows cap the reserve at half their size. Summary output has its own limit.",
  },
  preservation: {
    example:
      "tokens 20000 keeps a recent tail of about 20,000 tokens. ratio 0.3 keeps about 30% of the conversation token estimate. The cut moves to keep tool calls and results together.",
    title: "Recent history",
    effect:
      "Keeps a recent tail verbatim during summarization, with tool calls and their results kept together.",
    reason:
      "The default, auto, keeps the smaller of about 20,000 recent tokens and a quarter of the model window, so small windows still leave something to summarize. More preserved text leaves less room for a summary.",
  },
  compactionPrompt: {
    title: "Summary template",
    effect:
      "The instruction sent with older history to produce a continuation summary. Choose a built-in template or a UTF-8 .md file. Details show the full text.",
    reason:
      "A concise handoff costs fewer tokens; structured sections can retain more task state. Neither guarantees that every detail survives. Applies to Model summary, Structured summary and Pipeline.",
    example:
      "Choose Structured checkpoint for six sections, Codex handoff for brief content guidance, or ./summary.md for your own instructions. Structured summary uses separate built-in initial, update and active-turn instructions; a custom template replaces all three.",
  },
  compactionMaxTokens: {
    title: "Summary output limit",
    effect:
      "Overrides the output token limit only for summary calls. Zero uses the provider configuration. The request inspector shows the actual limit sent. Summary calls inherit the current session reasoning effort; leaving it unset does not disable thinking.",
    reason:
      "A larger allowance can retain more detail but consumes context and generation time. Choose a limit supported by your model. Truncated responses are never applied.",
    example:
      "The Checkpoint template composition allows 13,107 output tokens. Structured summary uses the provider limit by default. This setting is independent of context reserve. Ordinary replies keep their existing limit.",
  },
  compactionAppendCallPaths: {
    title: "Append file-call paths",
    effect:
      "Adds the covered read and write/edit call paths after the model's summary. Off by default. Applies to Model summary and Pipeline only; Structured summary always keeps its cumulative inventory.",
    reason:
      "Off saves space and lets the summary retain important paths. The model may omit a path. On lists all referenced paths from original call arguments, including denied or unresolved calls; it does not prove execution success.",
    example:
      "After reading src/pay.ts and 60 diagnostic logs, Off keeps the model's summary as returned. On also appends the full call-path list. Changes affect the next compaction, not an existing summary. Original history stays in the session log.",
  },
  compactionLogPointer: {
    title: "Point summaries to the log",
    effect:
      "Ends each text summary with one line naming the session log and the lines it covers, with a grep command that prints short excerpts. On by default. Not added to native compaction or in-memory sessions.",
    reason:
      "A summary drops exact values such as error codes, ports and hashes; with the line the model can search the original history instead of guessing. The session log also contains content you excluded or rewrote with Alt+E, other branches and reasoning, so the model can read those back after a compaction. Turn it off to keep them out of reach.",
    example:
      "After a long debugging session is compacted, asking for the exact error code lets the model grep the log for it. Off leaves only the summary. Changes affect the next compaction, not an existing summary.",
  },
  compactionAcceptance: {
    title: "Summary application",
    effect:
      "Complete applies a nonempty, normally completed summary. Smaller also requires a smaller next context. Reduced additionally requires more than 10% reduction of the covered text. Cancellation and truncated output never apply.",
    reason:
      "Complete follows the reference behavior without discarding a valid handoff for its size. Smaller and Reduced save context at the risk of paying for an unused summary. Overflow retries still require a reduction.",
  },
  planReminder: {
    title: "Stale-plan reminder",
    effect:
      "After this many steps without a plan update, appends the open plan to model context. Zero disables this reminder. Recovery after compaction is separate.",
    reason:
      "Off by default: an unchanged plan is not evidence that the model forgot it. Enable a cadence when you find it useful.",
  },
  execution: {
    title: "Tool scheduling",
    effect:
      "Sequential runs calls one at a time. Parallel groups adjacent calls declared safe to run together; results keep their original order.",
    reason:
      "Sequential makes ordering straightforward. Parallel can reduce time for independent reads.",
  },
  steering: {
    example:
      "While the model is reading files, send 'Do not edit yet'. Step delivers it after the tool batch; turn waits until the model finishes calling tools. Neither undoes work already performed.",
    title: "Message delivery",
    effect:
      "Step delivers your queued message after a tool batch. Turn waits until the model stops calling tools.",
    reason:
      "Step lets you redirect ongoing work earlier. Turn lets the current chain finish first.",
  },
  maxSteps: {
    title: "Main turn step limit",
    effect:
      "One model response and its tool batch count as one step. The limit stops before another loop step; it does not cap individual tools, tokens, elapsed time, transport retries, or compaction requests.",
    reason:
      "No limit by default: continue until the model finishes or you interrupt. A low limit can leave work unfinished. It does not change the selected model or its reasoning effort.",
    example:
      "20 permits up to 20 loop steps in one turn; none removes the cap. A response containing three tool calls still counts as one step.",
  },
  maxCost: {
    title: "Session cost limit",
    effect:
      "Stops the turn after a step once the session's estimated cost, as the status bar counts it, reaches this many US dollars. A new turn at or over the limit is refused before any request.",
    reason:
      "No limit by default. Use it for unattended runs. The step that crosses the limit still finishes. Child sessions count toward it.",
    example:
      "0.5 stops once the estimate reaches $0.50; none removes the cap. It needs a price for the model.",
  },
  review: {
    title: "Review after a turn",
    effect:
      "Changes: when a turn ends after a successful write or edit, a fresh reviewer gets your request and the turn's file changes, with read and bash only. It lists the requirements, runs the code to check them and returns a verdict. If it finds the task unfinished, its feedback goes to the model as one message and the turn continues; the next end of that turn is not reviewed.",
    reason:
      "Off by default. Each reviewed turn costs one reviewer session, plus the model's follow-up when the reviewer objects. The reviewer is told not to change files, but bash can still write.",
    example: "changes",
  },
  reviewModel: {
    title: "Reviewer model",
    effect:
      "The provider/model the reviewer runs on. Not set uses the session's current model, so the model checks its own work.",
    reason:
      "A different model is a more independent check. An unknown model ends the review with an error before any request; your turn is not affected.",
    example: "deepseek/deepseek-chat",
  },
  autoRetry: {
    title: "Automatic retry",
    effect:
      "On retries a turn's request after rate limits, overload, server errors and dropped connections, within the provider's retry limit. Off ends the turn at the first such error. Summary requests keep their own retries.",
    reason:
      "On by default: most transient errors clear within seconds. Turn it off when a caller handles failures itself and needs the first error immediately.",
  },
  steeringMode: {
    title: "Steering batch size",
    effect:
      "One at a time delivers one eligible steering message per boundary. All delivers the eligible steering messages together. Follow-ups have their own batch size.",
    reason:
      "One at a time gives each new instruction a model response before the next one. All combines queued instructions in one request.",
  },
  followUpMode: {
    title: "Follow-up batch size",
    effect:
      "One at a time delivers one eligible follow-up after the current response. All delivers the eligible follow-ups together. Paused inputs remain paused.",
    reason:
      "One at a time preserves separate responses to queued follow-ups. All combines their requirements in one request.",
  },
  "facts.repeats": {
    title: "Repeated-error note",
    effect:
      "Adds a factual note to a tool result when the same arguments failed earlier in this session.",
    reason: "Expose prior failure evidence without choosing the model's next action.",
  },
  "facts.slow": {
    title: "Slow-call note",
    effect:
      "Adds timing information when a call exceeds 30 seconds and five times the session median for that tool.",
    reason: "Make unusual latency visible. The threshold is heuristic and can be disabled.",
  },
  "facts.date": {
    title: "Date-change note",
    effect: "Appends a date update before the next request when the calendar date changes.",
    reason: "Keep time-sensitive context current without rewriting the cached prefix.",
  },
  screen: {
    title: "Terminal screen",
    effect:
      "Alternate screen uses Clarook's own scrolling. Main screen keeps terminal scrollback. Changes require a restart.",
    reason: "Alternate screen keeps navigation and selection inside the workspace.",
  },
  fold: {
    example:
      "Fold a 200-line tool result to a short screen preview. This setting does not shorten what is sent to the model; expand the block to read the recorded result.",
    title: "Fold tool output",
    effect: "Collapses tool output on screen. The model still receives the full tool result.",
    reason: "Keep the conversation readable; expand output whenever you need it.",
  },
  foldLines: {
    title: "Output preview lines",
    effect: "Sets how many lines a folded tool result shows.",
    reason: "Five lines give a short preview without filling the conversation.",
  },
  foldSteps: {
    title: "Expanded recent steps",
    effect: "Older requests fold to one line. Zero keeps all steps expanded.",
    reason: "Keep the newest three steps open while preserving access to earlier work.",
  },
  externalEditor: {
    title: "External draft editor",
    effect:
      "Ctrl+G opens the current draft in this editor. Saving and exiting returns its text to the input box.",
    reason:
      "Leave the command empty to use VISUAL or EDITOR. Set it here to choose a different editor for Clarook.",
    example: "code --wait",
  },
  doubleEscape: {
    title: "Double Esc",
    effect:
      "While Clarook is idle and the input is empty, pressing Esc twice within half a second opens the session tree, where you can continue from an earlier point.",
    reason:
      "Tree is the quickest way back to an earlier message. Choose none if you press Esc repeatedly out of habit; /session tree still opens it.",
  },
  cacheWarming: {
    title: "Cache warming",
    effect:
      "Before the provider's prompt cache entry expires, Clarook repeats the last request with a one-token output limit so the entry stays alive. Each refresh is a paid request; its usage is added to the session totals and shown in the transcript. It is sent only when the model declares a promptCache lifetime for the active cacheRetention tier and the expected saving is at least $0.05.",
    reason:
      "Off sends nothing. Streaming covers long tool calls inside a run, where the next request is certain. Idle also covers the time you spend reading or thinking, where only some sessions continue, so fewer refreshes pay off.",
    example: "streaming",
  },
  cacheRetention: {
    title: "Cache retention",
    effect:
      "Short uses the provider's default prompt cache lifetime. Long asks for extended retention: Anthropic cache breakpoints carry ttl 1h, and OpenAI requests carry prompt_cache_retention 24h. Cache warming then times its refresh from the model's promptCache.long lifetime instead of promptCache.short.",
    reason:
      "Keep short for steady back-and-forth work. Choose long when pauses between requests often exceed a few minutes; Anthropic bills one-hour cache writes at twice the input price, so it pays off only when the entry is read again.",
    example: "long",
  },
  offline: {
    title: "Offline",
    effect:
      "Stops the two things Clarook fetches on its own: the release check at startup and the daily refresh of the model catalog from models.dev. Model requests, tools you run and commands such as clarook update still use the network.",
    reason:
      "Leave it off to keep model limits and prices current. Turn it on for a machine that must not make unrequested connections; the cached or built-in catalog is used instead.",
    example: "true",
  },
  redraw: {
    title: "Redraw",
    effect:
      "Cells writes only the characters that changed between two frames, and falls back to whole lines where a character's width is uncertain. Rows rewrites every changed line in full.",
    reason:
      "Cells sends far less to the terminal, which matters over a slow connection. Choose rows if text appears shifted or leaves stray characters, which happens when the terminal measures character widths differently.",
    example: "rows",
  },
  animation: {
    title: "Animation",
    effect:
      "While Clarook works, the mark in the header breathes and a light sweeps across the working label. Smooth redraws those two lines about twelve times a second; steady steps twice a second without the sweep; off keeps them still.",
    reason:
      "Smooth is easy on the eye in a local terminal. Choose steady or off over a slow connection, inside a recorder, or when motion distracts you.",
    example: "steady",
  },
  mermaid: {
    title: "Mermaid diagrams",
    effect:
      "Draws Mermaid code blocks in replies as diagrams made of box-drawing characters. A diagram wider than the text column, or one the renderer cannot lay out, stays a code block.",
    reason:
      "Streaming shows the diagram take shape. Final avoids redrawing a half-written diagram on every chunk. Off keeps the source, which is what you want when you plan to copy it.",
    example: "final",
  },
  inlineImages: {
    title: "Inline images",
    effect:
      "Draws images from tool results and your own messages inside the transcript when the terminal supports the Kitty or iTerm2 image protocol. The text summary line stays either way.",
    reason:
      "Auto follows what the terminal reports. Force a protocol when a multiplexer hides it, or turn it off if images disturb scrolling in your terminal.",
    example: "kitty",
  },
  imageWidthCells: {
    title: "Inline image width",
    effect:
      "Limits how wide an inline image is drawn, in terminal columns. Height follows the image's proportions.",
    reason: "60 columns keeps a screenshot readable without filling a wide terminal.",
    example: "80",
  },
  theme: {
    title: "Theme",
    effect:
      "Sets the accent colors of the terminal interface. Eagle is feather gold, raven is feather purple; both choose a dark or light set from your terminal's background, switch sets when the terminal reports a light or dark change, and paint no backgrounds of their own. System draws with your terminal's own 16 colors instead: magenta accents, red errors, yellow notices, green success, faint secondary text. Any other name loads a JSON file from the themes folder in your Clarook home.",
    reason:
      "Eagle and raven share one structure, so pick by taste. Choose system when the terminal's color scheme should decide every color; its marks do not animate between shades. Write a custom file when you want other accent colors; body text stays in your terminal's own color unless the file sets it.",
    example: '{ "base": "raven", "colors": { "accent": "#8fb4ff" } }',
  },
  statusStyle: {
    title: "Status-bar style",
    effect:
      "Changes the layout of the live status bar. Highlight a style to preview it before applying.",
    reason:
      "The thin rail is the built-in starting style. All styles use the same selected readings.",
  },
  statusWidgets: {
    title: "Status-bar contents",
    effect:
      "Choose which readings appear. Selected readings wrap instead of disappearing when the terminal is narrow. Urgent failures stay visible.",
    reason:
      "Start with context, cache, model, effort, compaction, estimated cost, queued input and reading position; add other readings when they help.",
  },
  showCostEstimate: {
    title: "Cost details",
    effect:
      "Adds the estimate, or the known subtotal and why the rest is missing, to /inspect usage and to one-shot JSON summaries. The estimate uses reported tokens and saved price data; it is not the provider's bill. The status bar's cost reading is chosen under status-bar contents.",
    reason:
      "Off by default because the details are for checking usage; the status bar already shows the rough amount.",
  },
  results: {
    title: "Tool output previews",
    effect:
      "Chooses count, first lines, last lines, or full output per tool. Errors remain visible. This changes the screen only.",
    reason:
      "File tools show counts, shell output shows its tail, and other tools show their first lines.",
  },
  notify: {
    title: "Desktop notifications",
    effect: "Controls notifications when a turn ends. Delivery depends on your terminal.",
    reason:
      "Notify only while unfocused so Clarook can call you back without interrupting active work.",
  },
  checkUpdates: {
    title: "Update notifications",
    effect:
      "Checks the public release version once after startup. Shows a manual update command when newer; never installs automatically.",
    reason:
      "Keep updates visible without interrupting work. Turn off to avoid this network request. Applies at the next start.",
  },
};

export type SetupScope = "session" | "defaults";
export function setupGuide(def: SettingDef): Guide {
  return (
    SETUP_GUIDE[def.key] ?? {
      title: def.key,
      effect: def.note,
      reason: "Use the built-in starting value, or choose your own.",
    }
  );
}

/** 展示名称只用于 UI;配置与命令仍使用同一组稳定的键和值。 */
export function setupValue(def: SettingDef, value: unknown): string {
  if (def.target === "mcp-server" && def.field === "exposure")
    return MCP_EXPOSURE_LABELS[value as McpExposure] ?? String(value);
  if (def.key === "codemode.timeoutMs" && value === 0) return "No deadline";
  if (def.key === "compactionRatio")
    return value ? `${Math.round(Number(value) * 1000) / 10}% of window` : "Off";
  if (def.key === "prompt.skills.sources") {
    const sources = Object.values((value ?? {}) as Record<string, string>);
    return `${sources.filter((v) => v === "on").length}/${sources.length} enabled`;
  }
  if (def.key === "model" && value === undefined) return "Configured default";
  if (def.key === "planReminder" && value === 0) return "Off";
  if (def.key === "maxSteps") return value == null ? "No limit" : `${value} steps / turn`;
  if (def.key === "maxCost")
    return value == null ? "No limit" : `${fmtUsd(Number(value))} per session`;
  if (def.key === "subagents.maxSteps")
    return value == null ? "Inherit parent limit" : `${value} steps / run`;
  if (def.key === "subagents.depth") return `${value} generation${value === 1 ? "" : "s"}`;
  if (def.key === "preservation" && value === undefined) return "Automatic";
  if (def.key === "effort" && value === undefined) return "Model default";
  if (def.key === "compactionMaxTokens" && value === 0) return "Provider default";
  if (def.key === "prompt.skills.include" && value === "all") return "All (including new skills)";
  if (def.key === "parts") {
    const chosen = Object.keys((value ?? {}) as object).length;
    return chosen ? `${chosen} chosen` : "Last loaded";
  }
  if (def.key === "statusWidgets") return `${Array.isArray(value) ? value.length : 0} shown`;
  if (def.key === "statusStyle")
    return STATUS_STYLES.find((style) => style.label === value)?.name ?? String(value);
  const labels: Record<string, Record<string, string>> = {
    extensionDiscovery: { all: "Personal and project", user: "Personal only", off: "Disabled" },
    projectTrust: { ask: "Ask", always: "Always load", never: "Never load" },
    "codemode.availability": { auto: "Automatic", on: "Enabled", off: "Disabled" },
    "codemode.mode": { on: "Alongside direct tools", only: "Code only" },
    "codemode.store": { branch: "Save on this branch", ephemeral: "This script only" },
    "prompt.skills.mode": { manual: "Manual", auto: "Automatic" },
    compaction: {
      llm: "Model summary",
      clear: "Clear tool results",
      pipeline: "Clear then summarize",
      summary: "Structured summary",
    },
    compactionTiming: {
      "before-and-after-turn": "Before requests and after turns",
      "before-request": "Before requests only",
    },
    compactionTrigger: { threshold: "Automatic", manual: "Manual", remind: "Notify only" },
    execution: { sequential: "One at a time", parallel: "Parallel safe calls" },
    steering: { step: "After each step", turn: "After the turn" },
    review: { off: "Off", changes: "Changes" },
    steeringMode: { "one-at-a-time": "One at a time", all: "All eligible messages" },
    followUpMode: { "one-at-a-time": "One at a time", all: "All eligible messages" },
    toolPrompts: { brief: "Brief", explain: "With guidance", rules: "With strict rules" },
    screen: { alt: "Alternate screen", main: "Terminal scrollback" },
  };
  if (labels[def.key]?.[String(value)]) return labels[def.key]?.[String(value)] as string;
  if (def.key === "modelCycle" && !(value as string[] | undefined)?.length)
    return "All configured models";
  if (def.type === "bool") return value ? "On" : "Off";
  if (def.type === "list")
    return `${Array.isArray(value) ? value.length : 0} ${def.key === "tools.disable" ? "disabled" : "selected"}`;
  if (def.type === "map") return `${Object.keys((value ?? {}) as object).length} custom previews`;
  // 文本项没有缺省就是没设;不能显示成选出来的 "Automatic"(见 afterEdit)。
  if ((def.type === "text" || def.type === "path") && value == null) return "Not set";
  if (def.type === "paths") return `${Array.isArray(value) ? value.length : 0} listed`;
  return value === undefined ? "Automatic" : String(value);
}

export function sameSetting(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** 合并预设只处理对象结构,不执行它;空数组和 false 必须覆盖原值。 */
export function mergeSetup(base: Preset, next: Preset): Preset {
  const merge = (
    a: Record<string, unknown>,
    b: Record<string, unknown>,
  ): Record<string, unknown> => {
    const out = { ...a };
    for (const [key, value] of Object.entries(b)) {
      if (["__proto__", "constructor", "prototype"].includes(key)) continue;
      out[key] =
        value && typeof value === "object" && !Array.isArray(value)
          ? merge((a[key] as Record<string, unknown>) ?? {}, value as Record<string, unknown>)
          : structuredClone(value);
    }
    return out;
  };
  return merge(base as Record<string, unknown>, next as Record<string, unknown>) as Preset;
}

/** 记录里的“没设”:列表是空表,其余是 null。 */
export const emptySetting = (def: SettingDef): [] | null =>
  def.type === "list" || def.type === "paths" ? [] : null;

/** 只保存登记的设置,避免把供应商连接信息或凭据混进方案。 */
export function setupSnapshot(
  defs: readonly SettingDef[],
  read: (def: SettingDef) => unknown,
): Preset {
  // 界面每次刷新状态都会取一份快照;这里的对象是刚建的,直接原地写,不逐键复制整棵树。
  const preset: Record<string, unknown> = {};
  for (const def of defs) {
    if (def.target !== "preset") continue;
    const value = read(def);
    const parts = def.key.split(".");
    let at = preset;
    for (const part of parts.slice(0, -1)) {
      at[part] ??= {};
      at = at[part] as Record<string, unknown>;
    }
    // JSON 会丢弃 undefined;快照要保留“无限制/自动”,不能在下次启动继承后来改的 defaults。
    at[parts.at(-1) as string] = structuredClone(value ?? emptySetting(def));
  }
  return preset as Preset;
}

/**
 * 方案替换登记的设置,未纳入组装界面的配置细节继续保留。
 * 方案没写的键清掉,不补成内置缺省:写进配置的值会钉住,内置缺省以后再改它就不跟着变。
 */
export function replaceSetup(base: Preset | undefined, values: Preset): Preset {
  let remaining = base ?? {};
  for (const def of PRESET_SETTINGS)
    if (!isPathSetting(def)) remaining = setSetting(remaining, def.key, undefined);
  return mergeSetup(remaining, values);
}

export function configuredValue(def: SettingDef, defaults: Preset | undefined): unknown {
  return getSetting(defaults, def.key) ?? def.builtin;
}
