# Models and providers

## Provider protocols

Providers support OpenAI Chat Completions, OpenAI Responses and Anthropic Messages. See the [relay configuration example](../examples/config.relay.json) for compatible endpoints.

Transient failures are retried up to three times, with backoff starting at 2 seconds and each wait at most 60 seconds (`autoRetry`, on by default): rate limits, server errors, dropped connections, a stream that breaks before the reply finishes, and a Chat Completions stream that ends with `finish_reason: "error"` before any tool call started. When the server asks for a wait (`Retry-After`), Clarook waits that long up to 60 seconds; a longer wait fails at once. A provider's `retry` field changes these numbers. A broken stream is retried whatever it had carried: partial text, thinking and a half-received tool call are discarded, nothing from them is executed, and the transcript shows the retry. Once the server has marked the reply as finished, a connection that then hangs or drops does not cause a retry; the reply is kept. On Chat Completions the token usage may be missing in that case.

Some local servers and proxies never send `finish_reason`. When such a stream ends with `[DONE]`, Clarook treats it as finished: tool calls that arrived are run, otherwise the reply ends. A stream that stops without `[DONE]` is still retried. So is a reply that ends with `finish_reason: "tool_calls"` but contains no tool call and no text. On Chat Completions, thinking is read from the provider's `reasoningField` and from `reasoning_content`, `reasoning` or `reasoning_text`, whichever is not empty first. After a model switch, thinking written by another model is not sent back to the new one, and tool call ids the new protocol would reject are replaced with short ones in the request; the session file keeps the originals. To reach a provider through a proxy, set `HTTPS_PROXY` or `HTTP_PROXY` (see [Environment variables](settings.md#environment-variables)).

The `assemble` hook builds readable system/tail messages once per preparation boundary, including an enabled post-turn check. It can run again after a compaction wait, so keep it free of execution side effects. Native windows are carried separately.

Provider integrations pass a `PreparedInput` object: `provider.complete({ messages }, tools, options)`. Custom providers receive this object in `complete`, `wire` and `wireMap`; read its `messages` field. The former message-array signature has been removed. HTTP request bodies and recorded JSON for ordinary messages remain unchanged.

The Responses adapter exposes optional `provider.compact(input, options)` and `compactWire(input)` for the standalone native endpoint. Pass the returned `window` as `input.native` on the next call, with only current system instructions and new messages in `input.messages`. The entire returned window is replayed, including retained items and unknown fields; it is bound to the provider configuration, endpoint fingerprint and exact model. Current system instructions are not sent to compact; they are sent as instructions on the next ordinary request. Native requests omit ordinary generation settings and textual summary templates. An invalid successful response retains known usage on `ProviderError.usage`. Session compaction uses this transport through the same prepared input and event log; there is no automatic cross-strategy fallback or history reconstruction. Context budget helpers now live in `src/context.ts`; `contextSize().tokens` and `contextTokens()` return `null` while a native total is unknown. Custom providers must carry `input.native` or explicitly reject it, rather than sending only the readable messages.

## Add another provider

Run `/login` and choose **Other provider…**. Clarook lists the providers from the models.dev catalogue that it can talk to: OpenAI chat completions, OpenAI Responses, or Anthropic Messages. Type to filter, then press Enter. Clarook adds the provider to `config.json` with its protocol, base URL and key variable, and opens the key dialog. After the key is checked, choose a model from the provider's list; only the chosen model is written to the config. Providers that need an account-specific URL are not listed; add them under `providers` by hand with that URL (see [Provider fields](#provider-fields)). Providers with another protocol, such as Bedrock, Vertex, Gemini or Mistral's own API, are not listed either, because Clarook speaks only the three protocols above. Where such a provider also offers an OpenAI-compatible endpoint, add it under `providers` with `"protocol": "openai"` and that endpoint's `baseUrl`; its native API is not supported. When the catalogue is not available (offline, or not downloaded yet), the entry says so and points to the config file. Settings such as `dialect` and `reasoningField` are left at their defaults; set them by hand for a provider that needs them.

To delete a key that `/login` saved, run `/login` and choose **Remove a saved key…**. The row lists the providers whose key currently comes from the credentials file. Pick one and confirm, and its entry is removed from that file. A key in an environment variable or in the config is not touched and stays in effect.

## Provider fields

Each entry under `providers` in `config.json` describes one endpoint. Startup checks `protocol`, `baseUrl`, `models`, `dialect` and `chatTemplateArgs`; a wrong value stops startup with a message naming the provider. Other fields are read as written.

| Field | Meaning | Default | Example |
|---|---|---|---|
| `protocol` | Wire protocol: `openai` (Chat Completions), `openai-responses` or `anthropic` (Messages). Required. | none | `"openai"` |
| `baseUrl` | Endpoint address. Chat Completions requests go to `baseUrl` + `/chat/completions`. Required. | none | `"https://api.deepseek.com/v1"` |
| `models` | Model names, or model objects (below). Required. | none | `["deepseek-chat"]` |
| `apiKeyEnv` | Environment variable that holds the key. It wins over the credentials file. | none | `"RELAY_API_KEY"` |
| `apiKey` | Key written in the config, for demos and scripts. Used only when neither the variable nor the credentials file has one. | none | `"sk-…"` |
| `requiresApiKey` | `false` for a local or anonymous endpoint that needs no key. | `true` | `false` |
| `contextWindow` | Context window for every model of this provider. A model entry and the models.dev catalogue win over it. | the catalogue's value, otherwise 65,536, and a note says it was assumed | `200000` |
| `maxTokens` | Output limit sent with each request. A model entry and the catalogue win over it. | the catalogue's value; without one, `openai` sends none and `anthropic` sends 8192 | `16384` |
| `effortLevels` | Effort levels the models accept; a level that is not listed is lowered to the next one that is. A model entry and the catalogue win over it. | the catalogue's list, otherwise not checked | `["off", "low", "high"]` |
| `dialect` | `openai` only: how the effort level is written: `openai`, `deepseek`, `openrouter`, `qwen`, `zai`, `together`, `string-thinking`, `enable-thinking`, `chat-template` or `baseten`. | `openai` | `"deepseek"` |
| `chatTemplateArgs` | `chat-template` and `baseten` dialects only: the arguments for the server's chat template (below). A model entry's `chatTemplateArgs` is merged on top. | none | `{ "enable_thinking": { "$var": "thinking.enabled" } }` |
| `reasoningField` | `openai` only: the field that carries thinking. Clarook sends it back with every assistant message, which DeepSeek requires during tool use. | not sent back | `"reasoning_content"` |
| `thinkingMode` | `anthropic` only: `adaptive` or `budget` (budget tokens, for older Claude models). | `adaptive` | `"budget"` |
| `promptCache` | `anthropic` only: set cache breakpoints. Turn off for a relay that rejects them. | `true` | `false` |
| `reasoningSummary` | `openai-responses` only: `auto`, `concise`, `detailed` or `none`. | `auto` | `"concise"` |
| `transport` | `openai-responses` only: `sse`, `websocket`, `websocket-cached` or `auto` (see below). | `sse` | `"auto"` |
| `websocketConnectTimeoutMs` | `openai-responses` only: WebSocket handshake limit; `0` means none. | `15000` | `30000` |
| `extraBody` | Fields merged into every request body. A model entry's `extraBody` is merged on top. | none | `{ "top_p": 0.9 }` |
| `extraHeaders` | Headers added to every request. | none | `{ "X-Team": "docs" }` |
| `stallTimeoutMs` | A stream that sends nothing for this long fails and is retried; `0` means no limit. | `90000` | `120000` |
| `retry` | `maxRetries`, `baseDelayMs` and `maxDelayMs` for the retries described above. | `3`, `2000`, `60000` | `{ "maxRetries": 5 }` |
| `router` | `llama.cpp` marks a llama.cpp router; `clarook llama connect` writes it. | none | `"llama.cpp"` |
| `decisionModels` | Names of decision models that only answer classifier questions through `/v1/systemone` (see the llama.cpp section below). | none | `["triage-1"]` |

`dialect` decides which fields carry the effort level to an OpenAI-compatible endpoint:

- `openai` sends `reasoning_effort` with the level, and `none` for `off`.
- `deepseek` sends `thinking: { "type": "enabled" }` with `reasoning_effort` set to `low`, `high` or `max` (`medium` and `xhigh` are sent as `high`), and `thinking: { "type": "disabled" }` for `off`.
- `openrouter` sends `reasoning: { "effort": LEVEL }`, and `none` for `off`.
- `qwen`, for Qwen chat templates served by vLLM or SGLang, sends `chat_template_kwargs: { "enable_thinking": true, "preserve_thinking": true }` for any level, and the same object with `enable_thinking: false` for `off`.
- `zai` sends `thinking: { "type": "enabled", "clear_thinking": false }` for any level and `thinking: { "type": "disabled" }` for `off`.
- `together`, for Together AI, sends `reasoning: { "enabled": true }` for any level and `reasoning: { "enabled": false }` for `off`.
- `string-thinking` sends `thinking` with the level as a string, and `"none"` for `off`.
- `enable-thinking`, for Qwen on DashScope, sends `enable_thinking: true` for any level and `enable_thinking: false` for `off`.
- `chat-template` sends `chat_template_kwargs` with the entries of `chatTemplateArgs`.
- `baseten`, for Baseten, sends the same entries as `chat_template_args`. When `effortLevels` is known for the model, it also sends `reasoning_effort` with the level, and `none` for `off`.

A value in `chatTemplateArgs` is a string, number, boolean or `null`, sent as written, or a reference that Clarook fills in for each request. `{ "$var": "thinking.enabled" }` becomes `true` for any level and `false` for `off`. `{ "$var": "thinking.effort" }` becomes the level and is left out for `off`. Add `"omitWhenOff": true` to leave a reference out when the level is `off`. Any other reference stops startup. For a template that takes a switch and a level:

```json
{
  "dialect": "chat-template",
  "chatTemplateArgs": {
    "enable_thinking": { "$var": "thinking.enabled" },
    "reasoning_effort": { "$var": "thinking.effort" },
    "preserve_thinking": true
  }
}
```

pi names the `enable-thinking` format `qwen` and names Clarook's `qwen` format `qwen-chat-template`. Copy the format, not the name, from a pi configuration.

When no effort level is set, none of these fields is sent, except the fixed values in `chatTemplateArgs`. They are written after `extraBody` and replace a field of the same name there. With `openai` the output limit is sent as `max_completion_tokens`, with the other dialects as `max_tokens`. Any other `dialect` value stops startup.

A model entry is a name, or an object with `name` and any of these: `contextWindow`, `maxTokens`, `effortLevels`, `thinkingMode`, `chatTemplateArgs` and `extraBody` (each overrides the provider's), `price` in US dollars per million tokens (`input`, `output`, `cacheRead`, `cacheWrite`), `promptCache` (cache lifetimes, see below), `imageInput` (see below) and `classifier` (see [Code mode](codemode.md)).

Cost figures are estimates from one price per model. DeepSeek charges twice the listed price on weekdays from 01:00 to 04:00 and 06:00 to 10:00 UTC, except on Chinese public holidays. Clarook uses the lower price, so in those hours the real cost is about double what the status bar and `maxCost` count. Set `price` on the model to the higher values if you mostly work then.

`default` names the model a session starts with, as `provider/model`. `--model provider/model` picks another one at start. A suffix of one effort level sets the effort too: `--model deepseek/deepseek-chat:high`. The suffix must be `off`, `low`, `medium`, `high`, `xhigh` or `max`; any other suffix stays part of the model name, so `qwen3:8b` keeps working. An explicit `--effort` wins over the suffix.

On a first start the default is `deepseek-flash`. When DeepSeek has no API key and you never chose another default, Clarook starts with the first provider in your config that has a key, and with the first model listed for it: `anthropic/claude-opus-5` or `openai/gpt-5.5` with an unchanged config file. One line says so, on stderr in `clarook once` and as a note in the interface. The choice is not written to the config, so the built-in default applies again once DeepSeek has a key. A `default` with any other value is never replaced; `/model default` writes one. `"default": "deepseek-flash"` counts as never chosen, because the generated config file contains it; write `deepseek/deepseek-flash` to pin that model.

`--model` also takes part of a name. A name that matches no configured model exactly and fits none of the prefix rules (`claude-*` goes to the provider with the `anthropic` protocol, `deepseek-*` to DeepSeek, `gpt-*` to OpenAI) is looked up as a substring of the configured model names, ignoring case: `--model sonnet` picks `relay/claude-sonnet-5`. A name without a date suffix such as `-20261101` is preferred, then the greatest name in sort order, and Clarook prints `Using relay/claude-sonnet-5 for "sonnet".` on stderr. When the text matches models of several providers, startup stops and lists the best match of each; write `provider/model`. When no configured model matches, the catalogue models described below are searched the same way, so a catalogue update never changes a name that your config already answers. Only the command line does this. `default`, presets and `/model NAME` take exact names.

`/model` lists the models from your config first. Type to narrow the list. Below them it adds models from the models.dev catalogue, marked `from the catalogue`, for DeepSeek, Anthropic and OpenAI when that provider has an API key. Only models that support tool calls and are not deprecated appear. The provider entry must use the official address and the protocol from the generated config; relays and other providers get no added models. The same models appear in Ctrl+P, in the model choices of `/settings` and in RPC `get_available_models`, and an extension can select them with `setModel`. A catalogue model works with its full name in `/model`, `--model`, presets and `default`, and in a resumed session. Its price, context window and thinking format come from the catalogue. Picking one does not add it to your config; to change its settings, add it to the provider's `models`.

You can switch while a turn is running. The request already sent finishes with the old model, and the next request in the same turn uses the new one. If a failed request is waiting for a retry, the switch ends the wait and the request is sent to the new model. The provider's cache belongs to one model, so the first request after a switch reads the whole context at the full input price. A switch is refused while a summary is being written, when the new model has no key, when `maxCost` is set and the new model has no price, and when the context was compacted by the provider in a form only the old model can read.

Two key actions switch to the next or previous model without opening a list: `app.model.cycleForward` and `app.model.cycleBackward`. They have no default key; bind them under `keybindings` (see [Terminal](terminal.md)). They go through every configured model, or through the `modelCycle` setting when it lists something:

```json
{
  "defaults": { "modelCycle": ["anthropic/*", "openai/gpt-5.5:high"] },
  "keybindings": { "app.model.cycleForward": "alt+m", "app.model.cycleBackward": "alt+shift+m" }
}
```

An entry is `provider/model`, a model name alone, or either with `*` and `?` as wildcards, ignoring case. Entries also match catalogue models. A suffix such as `:high` sets that effort when the model's turn comes. The order is the order of the list. Models whose provider has no API key are skipped. When the current model is not in the range, the next one is the first of the range and the previous one is the last. RPC `cycle_model` uses the same range. A switch applies to the current session and is not saved as the default.

## Run a local OpenAI-compatible server

Ollama, LM Studio, the llama.cpp server and vLLM all serve Chat Completions. Add one provider for the server:

```json
{
  "default": "local/qwen3:8b",
  "providers": {
    "local": {
      "protocol": "openai",
      "baseUrl": "http://127.0.0.1:11434/v1",
      "requiresApiKey": false,
      "contextWindow": 32768,
      "models": ["qwen3:8b"]
    }
  }
}
```

Only `baseUrl` and the model name change between servers. The usual addresses are `http://127.0.0.1:11434/v1` for Ollama, `http://127.0.0.1:1234/v1` for LM Studio, `http://127.0.0.1:8080/v1` for the llama.cpp server and `http://127.0.0.1:8000/v1` for vLLM; use the model name the server lists. Set `contextWindow` to the context the server was started with: Clarook does not ask the server, and assumes 65,536 when the model catalogue does not list the model. When a request still exceeds the server's context, Clarook recognises the overflow errors of Ollama, LM Studio and the llama.cpp server, compacts once and sends again. A config file created by an earlier version has `"preservation": "tokens 20000"` under `defaults`; with a context below about 36,000 tokens that keeps the whole conversation and compaction has nothing to summarize, so change it to `"auto"` there or in `/settings`. When the server was started with an API key, replace `requiresApiKey` with `apiKeyEnv` naming the variable that holds it. For a llama.cpp server in router mode, `clarook llama connect` writes this entry for you (see below).

## Models without image input

When a model does not accept images, each request replaces the images in your messages and in tool results with a short placeholder, `(image omitted: model does not support images)`, one per run of images; in tool results it reads `(tool image omitted: model does not support images)`. The session keeps the original images: switch to a model that accepts them and they are sent again. Clarook takes this from the model catalog (models.dev input modalities). Set `imageInput` on a model entry to override it, for example `{ "name": "my-model", "imageInput": false }`. When neither the config nor the catalog says, images are sent. The request inspector's HTTP JSON shows what was sent.

## Use a WebSocket connection for Responses

Providers with `"protocol": "openai-responses"` send each request over a new HTTP connection by default. Set `transport` on the provider to keep one WebSocket connection open instead:

- `websocket` reuses the connection and still sends the full history each time.
- `websocket-cached` also continues from the previous response on that connection, so a request carries only the new input items. Clarook does this only when the history is exactly the previous request plus the previous answer; after you edit, drop or compact context it sends the full history again. If the server no longer has the previous response, the request is repeated once with the full history.
- `auto` behaves like `websocket-cached` and switches to HTTP streaming for the rest of the session if the connection cannot be opened or fails before the first event.

A connection is replaced after 55 minutes and closed after 5 idle minutes. `websocketConnectTimeoutMs` (default 15000) limits the handshake. Streaming, usage, request rewriting by extensions and wire recording work the same on both transports. The connection address is the provider's `baseUrl` with the `ws` scheme plus `/responses`; this has been verified against a local test server only, so the default stays `sse`.

## Keep the prompt cache warm

Provider prompt caches expire after a few minutes. When a tool call runs longer than that, or you pause to read, the next request pays full input price again. With `cacheWarming` on, Clarook repeats the last request with a one-token output limit shortly before the cache entry expires, so the entry stays alive.

Each refresh is a paid request, so this is off by default and bounded:

- Set `cacheWarming` to `streaming` to refresh only while a run is active, or `idle` to also refresh between your messages. `/settings cacheWarming` changes it for the current session right away.
- A model is eligible only when its config entry declares a lifetime for the active retention tier with `promptCache`, in seconds, for example `{ "name": "claude-sonnet-5", "promptCache": { "short": 300, "long": 3600 } }`. Use the conservative end of any published range. `cacheRetention` chooses the tier: `short` (default) uses the provider's default lifetime; `long` asks for extended retention, so Anthropic cache breakpoints carry `ttl: "1h"` and OpenAI Responses and Chat Completions requests carry `prompt_cache_retention: "24h"`. Anthropic bills one-hour cache writes at twice the input price and the session cost counts them at that rate. `cacheTtlSeconds` was replaced by `promptCache` and is rejected at startup. `cacheRetention` takes effect at the next start.
- Before every refresh Clarook estimates the saving from the model's prices and the last prompt size, and sends it only when the expected saving is at least $0.05. While a run is active the next request is certain; when idle Clarook assumes a 15% chance that you continue in time.
- Refreshing stops one hour after the real request while running, 30 minutes after it when idle, when the timer fires too late to be a cache hit, and as soon as you edit or compact the context, switch routes, change model, or when the tool declarations of the next request differ from the ones last sent (a tool-set change, a tool loaded through tool search, an MCP server adding, removing or redescribing a tool). A new request starts the count again.
- Requests routed by a virtual model, requests using a provider-side context window, and Anthropic requests with budget-based thinking are not refreshed, because repeating them would not hit the same cache entry.

A refresh adds a `cache warmed` line with its cost to the transcript and counts toward the session totals; it never enters the model's context. `/inspect usage` shows the next decision and the reason when nothing is scheduled. Extensions can override each decision with `onCacheWarmingDecision({ warmCost, missCost, continuationProbability, action })` by returning `{ action: "warm" }` or `{ action: "stop" }`; `stop` holds until the next real request.

### See when the cache has gone cold

Two lines report the same fact, before and after a request. Neither sends anything to the model or adds anything to the session.

- Before: when the model declares a lifetime with `promptCache`, more time than that has passed since the last request was sent (or since the last refresh), cache warming is not keeping the entry alive, and the next request would re-read at least 20,000 tokens or $0.10, one line appears above the input: `Cache likely expired · next request re-reads ~48k tokens ≈ $0.180`. The token count is the last request's input plus its output. The amount is those tokens at the cache-write price, or at the input price when the model has none. The line goes away once you send. It does not count down; it appears only after the lifetime has passed. With no declared lifetime nothing shows, because the provider gives no time to compare against. This is the case for DeepSeek and for Gemini's implicit cache, whose documentation describes best-effort caching rather than a lifetime, so do not declare one for them. After a compaction, a context edit, a model switch or a change of tools the next request re-reads on purpose, and the line does not appear.
- After: when a request kept the previous request's messages as its prefix, but the provider reported far fewer cache reads than the previous input, a line appears under that request: `Cache miss · hit 0% · re-read ~30k tokens ≈ $0.110 · idle 2m · provider miss, prefix kept`. The hit rate is the same number as the status bar's `cache`; at half or more the line starts `Cache partly reused` instead of `Cache miss`. When the model declares a lifetime and the idle time passed it, the end reads `cache expired, idle 12m` instead. The missed amount is the smaller of the two inputs minus this request's cache reads, and it must reach the same 20,000 tokens or $0.10. The idle time runs from the previous response (or the last refresh) to this request. This works for any provider that reports cache reads, with or without a declared lifetime. It is worked out from the session log each time the transcript is drawn, so a reopened session shows the same lines. Requests after a compaction, a context edit, a model switch or a change of tools, and requests without usage, get no line.

Before a model switch, the page that asks how to use the new model says how much the next request re-reads: `The next request re-reads ~30k tokens ≈ $0.120.` The amount is priced for the new model and left out when its price is unknown. The line appears from the same 20,000 tokens or $0.10. It does not appear when the provider reports no cache use or the declared lifetime has passed.

The status bar's `cache` reading names a reason when a request's hit rate falls below half of the previous request's, for example `cache 3% · tools changed`. The reason comes from the session log, in the inspector's words: the change between the two requests (`compaction`, `context edit`, `context drop`, `route selected`, `branch summary`, `model changed`, `tools changed`, `replay state changed`, or `prefix changed` when the message text no longer starts the same way); `cache expired, idle 12m` past a declared lifetime; `provider miss, prefix kept` when nothing changed and the provider still read less; `cause unknown` when there is nothing to compare with. A provider-side miss is never put down to a change in Clarook. The reason goes away with the next request that does not drop. `/inspect usage` lists these drops for the whole session under **Large cache misses**, with the request number from the inspector and the same reason. The `Cache miss` line, the status bar and this list always give the same reason for a request.

## Run local models with a llama.cpp router

Clarook can manage a [llama.cpp](https://github.com/ggml-org/llama.cpp) server running in router mode, that is, started without a model so it loads and unloads GGUF models on demand.

```bash
clarook llama connect                 # default http://127.0.0.1:8080; or pass the URL
clarook llama list
clarook llama load MODEL              # add --unload-others to free memory first
clarook llama unload MODEL
clarook llama search qwen             # GGUF repositories on Hugging Face
clarook llama quants OWNER/REPO
clarook llama download OWNER/REPO:Q4_K_M
```

`connect` adds a provider named `llama.cpp` with `"router": "llama.cpp"` to your config. Inside the TUI, `/llama` shows the router's current models: pick an unloaded model to load it, a loaded one to unload it, or **Download model…** to search Hugging Face. While Clarook waits for the router to answer, a line says so and Esc stops waiting. While a load or download runs, Enter or Esc asks whether to stop it. A stopped or interrupted download stays in the list as `incomplete`; pick it again to continue it. When other models are loaded, Clarook asks whether to unload them first; it never unloads silently and never deletes model files.

Loaded and sleeping models appear in `/model` as `llama.cpp/NAME`. With router autoload on, unloaded models appear too and load on first use. The list is rebuilt from the router's state at session start, on `/reload` and after each `/llama` action. Every chat model is also offered to scripts as a classifier; decision models, which the router reports with `decisions` output, are offered only as classifiers and answer through `/v1/systemone`. To use that endpoint on another server, list the names under `decisionModels` on the provider.

The server performs downloads itself, so for gated repositories it needs `HF_TOKEN` in its own environment. Search reads `HF_TOKEN` or the Hugging Face token file when present. Set `LLAMA_API_KEY` when the server was started with `--api-key`.
