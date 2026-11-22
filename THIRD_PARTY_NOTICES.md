# Third-party notices

Clarook's summary templates in `src/compaction-presets.ts` and checkpoint implementation in `src/compaction.ts` copy or adapt the sources below. They use Clarook's event projection and provider interfaces. Composition details identify the imported behavior and remaining differences. Source references do not imply affiliation or endorsement.

## Pi

Copyright (c) 2025 Mario Zechner.

The checkpoint system, initial, update and turn-prefix instructions are copied from `packages/coding-agent/src/core/compaction/{compaction,utils}.ts` at commit `7d073328e44337d3292a7db9b0f0308f679c5e97` in [earendil-works/pi](https://github.com/earendil-works/pi). Recent-history selection, text serialization, tool-result clipping and split-turn summary composition are adapted from those files and `core/tools/truncate.ts`. The `summary` strategy derives cumulative file-call paths from Clarook's original events rather than storing a second file list. It cannot recover unrecorded nested calls or paths missing from imported histories. Provider cache/routing, output limits and overflow recovery remain Clarook's own. The generic `llm` strategy uses the initial template in its existing one-request flow; it does not gain the split-turn algorithm.

The explicit branch-summary format in `src/branch-summary.ts` is copied and adapted from `core/compaction/branch-summarization.ts` at the same commit. Clarook keeps its event-after-target navigation, source edits/exclusions, single-fact commit, original-log request receipts and current effort. It includes readable tool results, uses its existing context reserve, rejects unreadable native source windows, and omits Pi extension overrides and cumulative file-list trailers.

Tool discovery in `src/tool-discovery.ts` adapts BM25 ranking, Unicode/identifier tokenization and local schema-reference text extraction from `packages/coding-agent/src/extensions/tool-search/tool.ts` at the same fixed commit. Clarook uses its existing TypeBox, tool execution and request snapshots. Active selections are written to its original route journal when accepted or invalidated; no Pi system-message store, script runtime, persistent search index or permanent loaded-intent cache is transplanted. Ordinary request ordering and per-server resource entry points remain Clarook's existing contracts.

License: MIT. See [licenses/pi-MIT.txt](licenses/pi-MIT.txt).

## OpenAI Codex

OpenAI Codex. Copyright 2025 OpenAI.

The concise handoff template is adapted from `codex-rs/prompts/templates/compact/prompt.md` at commit `398500106707f0a3217c7cf83edc2bf226cc342f` in [openai/codex](https://github.com/openai/codex). Clarook rewrites the instructions and adds its shared task-history boundary. No provider-native compaction implementation or Ratatui code is included by this adaptation.

License: Apache-2.0. See [licenses/Apache-2.0.txt](licenses/Apache-2.0.txt).

## ZCode

Copyright 2026 Z.AI Co., Ltd.

The detailed nine-section template is adapted from `apps/zcode-cli/packages/core/src/compact/prompt.ts` at commit `3c5b227649371507ddc4eb46ac5133afe6db1cab` in [zai-org/ZCode](https://github.com/zai-org/ZCode). Clarook rewrites the instructions and placeholders, emits summary text only, and omits analysis tags, XML extraction, and continuation wrappers. The configured reference uses fixed budgets and does not reproduce ZCode's runtime.

License: Apache-2.0. See [licenses/Apache-2.0.txt](licenses/Apache-2.0.txt). ZCode's NOTICE identifies its first-party code as Apache-2.0 and third-party components as separately licensed; this adaptation includes no such third-party components.

## OpenCode

Copyright (c) 2025 opencode.

The five-section work-state template is adapted from `packages/core/src/session/compaction.ts` at commit `148842ef7cb1bc34192b3fff57d0f9721ab9c801` in [anomalyco/opencode](https://github.com/anomalyco/opencode). Clarook rewrites the instructions and placeholders, uses its existing message stream to merge prior summaries, and does not copy tool-output pruning or context serialization.

The local ESM reload resolver is adapted from `packages/plugin/src/source.node.ts` at commit `617a770aecc757ec79cc08f7727a1d5d3801e210`. Clarook retains native Node resolution and local dependency generation tags, with its own runtime leases and candidate activation. It does not transplant file watchers, dependency-fingerprint caches or the plugin supervisor.

License: MIT. See [licenses/opencode-MIT.txt](licenses/opencode-MIT.txt).

## TypeBox tool value conversion

`src/tool-values.ts` adapts composite-schema traversal and reference handling from `src/value/convert/convert.ts` and `src/value/deref/deref.ts` in [sinclairzx81/sinclair-typebox](https://github.com/sinclairzx81/sinclair-typebox/tree/a6f7d52e85eddc608f086fb14b5c1511ba77cbea), tag `0.34.52`. Scalar conversion remains delegated to the installed TypeBox implementation. Local copies preserve own JSON property names and schema symbols; union alternatives use the same copy routine, and object conversion reads own properties only.

Copyright (c) 2017-2026 Haydn Paterson. Licensed under the MIT License; see [licenses/typebox-MIT.txt](licenses/typebox-MIT.txt).

## Explicit resource discovery

`cli/resource-paths.ts` follows the explicit skill-directory and prompt-directory discovery rules in `packages/coding-agent/src/core/{skills,prompt-templates}.ts` at Pi commit `7d073328e44337d3292a7db9b0f0308f679c5e97`. Clarook retains its parsers, typed preparation results, resource precedence and original event log. It records extension registration sources without adding a resource store.

Ignore-file matching is delegated to `ignore` version `7.0.8` ([kaelzhang/node-ignore](https://github.com/kaelzhang/node-ignore)). Copyright (c) 2013 Kael Zhang and contributors. Licensed under the MIT License; see [licenses/ignore-MIT.txt](licenses/ignore-MIT.txt).

## Codemode runtime

Clarook maintains its own Node Worker/QuickJS implementation in `src/codemode-{runtime,worker,protocol,prelude,types,source,declarations}.ts`. Source parsing, declaration rendering and VM/RPC behavior are adapted from `packages/codemode/src` at Pi version `1.5.0`, commit `7d073328e44337d3292a7db9b0f0308f679c5e97`. Clarook does not depend on or bundle `@earendil-works/pi-codemode`. Local implementation retains only the Node execution path needed by Clarook; portable hosts, remote execution, durable workflows and snapshot facilities are not transplanted.

`src/codemode.ts` adapts worker admission, tool-to-script values, discovery and successful branch-store write sets from `packages/coding-agent/src/extensions/codemode/{execute,tool}.ts` at that commit. Nested execution and persistent store writes use Clarook's original tool gateway and event log. Own JSON data properties preserve every string key, including `__proto__`, without a dependency patch. Published packages bundle the exact `quickjs-wasi@3.6.2` engine dependency.

Copyright (c) 2025 Mario Zechner. License: MIT. See [licenses/pi-MIT.txt](licenses/pi-MIT.txt).

`src/codemode-models.ts` follows the typed model operations contract in Pi's `packages/coding-agent/src/extensions/codemode/execute.ts` at the same version. `src/providers/openai-decisions.ts` follows its classifier mapping from `packages/ai/src/api/openai-decisions.ts`. Clarook maintains the current official OpenAI Decisions and Images adapters, uses the original journal for each operation receipt, and retains images through its existing tool output.

The runtime depends on `quickjs-wasi` version `3.6.2` ([vercel-labs/quickjs-wasi](https://github.com/vercel-labs/quickjs-wasi)), distributed under the MIT License. See [licenses/quickjs-wasi-MIT.txt](licenses/quickjs-wasi-MIT.txt) for its included copyright and license notice. This is a QuickJS VM heap limit, not a process-wide memory or external-side-effect guarantee.

The bundled QuickJS-NG engine retains its own MIT notice in [licenses/quickjs-ng-MIT.txt](licenses/quickjs-ng-MIT.txt). The `quickjs-wasi@3.6.2` source tag points to commit `5a7a0eeda87c99542f8cf3095b6d61ecfa755977`, whose `quickjs-ng` submodule is fixed at `6d46d07d04041b40f4f49eaa7fdebe44c314c699`. The wrapper's license does not replace the engine's original authorship notice.

## Session export viewer

Exported session pages embed `assets/highlight.min.js`, the browser build of highlight.js version `11.11.1` ([highlightjs/highlight.js](https://github.com/highlightjs/highlight.js)), unmodified. Copyright (c) 2006 Ivan Sagalaev and contributors. Licensed under the BSD 3-Clause License; see [licenses/highlight.js-BSD-3-Clause.txt](licenses/highlight.js-BSD-3-Clause.txt).

## Terminal interface

Clarook's terminal interface in `cli/ui/` is its own implementation. Its behavior was written against `@earendil-works/pi-tui` version `0.84.4` as a reference: key sequence tables, editor key behavior, keybinding action names and Markdown layout follow that library so that existing configuration and habits keep working. Clarook does not depend on or bundle the library; it is installed only for tests, which compare the two implementations.

Copyright (c) 2025 Mario Zechner. License: MIT. See [licenses/pi-MIT.txt](licenses/pi-MIT.txt).
