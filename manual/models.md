# Models and providers

## Provider protocols

Providers support OpenAI Chat Completions, OpenAI Responses and Anthropic Messages. See the [relay configuration example](../examples/config.relay.json) for compatible endpoints.

Transient failures are retried twice with backoff (`autoRetry`, on by default): rate limits, server errors, dropped connections, and a stream that breaks before the reply finishes. A broken stream is retried whatever it had carried: partial text, thinking and a half-received tool call are discarded, nothing from them is executed, and the transcript shows the retry.

The `assemble` hook builds readable system/tail messages once per preparation boundary, including an enabled post-turn check. It can run again after a compaction wait, so keep it free of execution side effects. Native windows are carried separately.

Provider integrations pass a `PreparedInput` object: `provider.complete({ messages }, tools, options)`. Custom providers receive this object in `complete`, `wire` and `wireMap`; read its `messages` field. The former message-array signature has been removed. HTTP request bodies and recorded JSON for ordinary messages remain unchanged.

The Responses adapter exposes optional `provider.compact(input, options)` and `compactWire(input)` for the standalone native endpoint. Pass the returned `window` as `input.native` on the next call, with only current system instructions and new messages in `input.messages`. The entire returned window is replayed, including retained items and unknown fields; it is bound to the provider configuration, endpoint fingerprint and exact model. Current system instructions are not sent to compact; they are sent as instructions on the next ordinary request. Native requests omit ordinary generation settings and textual summary templates. An invalid successful response retains known usage on `ProviderError.usage`. Session compaction uses this transport through the same prepared input and event log; there is no automatic cross-strategy fallback or history reconstruction. Context budget helpers now live in `src/context.ts`; `contextSize().tokens` and `contextTokens()` return `null` while a native total is unknown. Custom providers must carry `input.native` or explicitly reject it, rather than sending only the readable messages.

## Add another provider

Run `/login` and choose **Other provider…**. Clarook lists the providers from the models.dev catalogue that it can talk to: OpenAI chat completions, OpenAI Responses, or Anthropic Messages. Type to filter, then press Enter. Clarook adds the provider to `config.json` with its protocol, base URL and key variable, and opens the key dialog. After the key is checked, choose a model from the provider's list; only the chosen model is written to the config. Providers that need their own SDK (for example Bedrock, Vertex or Gemini) or an account-specific URL are not listed; add those under `providers` by hand. When the catalogue is not available (offline, or not downloaded yet), the entry says so and points to the config file. Settings such as `dialect` and `reasoningField` are left at their defaults; set them by hand for a provider that needs them.

## Models without image input

When a model does not accept images, each request replaces the images in your messages and in tool results with a short placeholder, `(image omitted: model does not support images)`, one per run of images. The session keeps the original images: switch to a model that accepts them and they are sent again. Clarook takes this from the model catalog (models.dev input modalities). Set `imageInput` on a model entry to override it, for example `{ "name": "my-model", "imageInput": false }`. When neither the config nor the catalog says, images are sent. The request inspector's HTTP JSON shows what was sent.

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
- Refreshing stops one hour after the real request while running, 30 minutes after it when idle, when the timer fires too late to be a cache hit, and as soon as you edit or compact the context, switch routes or change model. A new request starts the count again.
- Requests routed by a virtual model, requests using a provider-side context window, and Anthropic requests with budget-based thinking are not refreshed, because repeating them would not hit the same cache entry.

A refresh adds a `cache warmed` line with its cost to the transcript and counts toward the session totals; it never enters the model's context. `/inspect usage` shows the next decision and the reason when nothing is scheduled. Extensions can override each decision with `onCacheWarmingDecision({ warmCost, missCost, continuationProbability, action })` by returning `{ action: "warm" }` or `{ action: "stop" }`; `stop` holds until the next real request.

### See when the cache has gone cold

Two lines report the same fact, before and after a request. Neither sends anything to the model or adds anything to the session.

- Before: when the model declares a lifetime with `promptCache`, more time than that has passed since the last request was sent (or since the last refresh), cache warming is not keeping the entry alive, and the next request would re-read at least 20,000 tokens or $0.10, one line appears above the input: `Cache likely expired · next request re-reads ~48k tokens ≈ $0.180`. The token count is the last request's input plus its output. The amount is those tokens at the cache-write price, or at the input price when the model has none. The line goes away once you send. It does not count down; it appears only after the lifetime has passed. With no declared lifetime nothing shows, because the provider gives no time to compare against. This is the case for DeepSeek and for Gemini's implicit cache, whose documentation describes best-effort caching rather than a lifetime, so do not declare one for them. After a compaction, a context edit, a model switch or a change of tools the next request re-reads on purpose, and the line does not appear.
- After: when a request kept the previous request's messages as its prefix, but the provider reported far fewer cache reads than the previous input, a line appears under that request: `Cache miss · re-read ~30k tokens ≈ $0.110 · idle 12m`. The missed amount is the smaller of the two inputs minus this request's cache reads, and it must reach the same 20,000 tokens or $0.10. The idle time runs from the previous response (or the last refresh) to this request. This works for any provider that reports cache reads, with or without a declared lifetime. It is worked out from the session log each time the transcript is drawn, so a reopened session shows the same lines. Requests after a compaction, a context edit, a model switch or a change of tools, and requests without usage, get no line.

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

`connect` adds a provider named `llama.cpp` with `"router": "llama.cpp"` to your config. Inside the TUI, `/llama` shows the router's current models: pick an unloaded model to load it, a loaded one to unload it, or **Download model…** to search Hugging Face. While a load or download runs, Enter or Esc asks whether to stop it. When other models are loaded, Clarook asks whether to unload them first; it never unloads silently and never deletes model files.

Loaded and sleeping models appear in `/model` as `llama.cpp/NAME`. With router autoload on, unloaded models appear too and load on first use. The list is rebuilt from the router's state at session start, on `/reload` and after each `/llama` action. Every chat model is also offered to scripts as a classifier; decision models, which the router reports with `decisions` output, are offered only as classifiers and answer through `/v1/systemone`. To use that endpoint on another server, list the names under `decisionModels` on the provider.

The server performs downloads itself, so for gated repositories it needs `HF_TOKEN` in its own environment. Search reads `HF_TOKEN` or the Hugging Face token file when present. Set `LLAMA_API_KEY` when the server was started with `--api-key`.
