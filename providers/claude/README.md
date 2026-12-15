# Claude Messages

Use Node.js 24. Run the offline extraction example from this directory with a fresh output path.

```sh
node src/cli.ts invoke --request fixtures/invoke.json --out ./out/demo
```

The CLI writes canonical `model-result.json` and prints its status, filename, and SHA-256. A completed replay with a failure status exits 3 and still writes the result. Invalid arguments, unreadable fixtures, and output errors exit 2. The CLI supports replay only and needs no credentials. To run the offline tests and example from the repository root, use `npm run verify -- providers/claude`.

Replay and live results return `invalid_output` with no output when the generated text copies the complete system prompt or all original conversation turns verbatim and in order. The conversation check accepts ordinary whitespace and presentation between turns and covers text split over response parts or structured values. A one-word prompt or single-turn conversation matches only if it equals the entire generated text. Citation checks continue to validate evidence excerpts and coordinates.

## Call from a worker

Import `invokeClaude`, `InvokeRequest`, `InvokeOptions`, and `ModelResult` from `src/index.ts`. Use the same typed request for replay and live. Provide a pinned model ID such as `claude-sonnet-4-6`, a versioned system prompt, ordered messages, a Contracts v1 scope, and the remaining limits for this invocation. The receipt records the request binding, model, prompt version, no-tools version, and Anthropic API version. [Model IDs and versioning](https://platform.claude.com/docs/en/about-claude/models/model-ids-and-versions) · [API versions](https://platform.claude.com/docs/en/api/versioning)

Models that return native thinking blocks can include them before the visible answer. The adapter validates and discards those blocks and their opaque contents. Reported token usage still covers the full Messages response. [Opus 5.5 migration guide](https://platform.claude.com/docs/en/models/opus-5-5/migration-guide) · [Thinking output](https://platform.claude.com/docs/en/build-with-claude/thinking#reading-thinking-output)

- Use `extract`, `plan`, or `review` with a root object schema. The supported subset is closed objects with named properties, arrays with an item schema, strings, integers, numbers, booleans, and null. Set `additionalProperties: false` on every object. The adapter sends `output_config.format` and validates the parsed output against the same schema.
- Use `answer` with native citations and at least one document block. Use `plain` for one contiguous evidence fragment with character citations, or `custom` for ordered text fragments with block citations. Evidence goes in user messages. Markdown source labels remain answer text. [Structured outputs](https://platform.claude.com/docs/en/build-with-claude/structured-outputs#feature-compatibility) · [Native citations](https://platform.claude.com/docs/en/build-with-claude/citations#citation-indices)
- Supply evidence as a verified Contracts v1 `Source` and its selected `EvidenceSpan`. Verify the source and its scope against the caller's input artifact before constructing the request. This adapter checks identity, access, source digest, scope digest, and UTF-8 boundaries. Only the approved byte slice becomes document content. Each returned citation attaches one or more exact half-open source ranges to its answer part.
- For replay, supply the recorded Messages response and its receipt's `requestDigest`. The digest binds ordered messages, source identities and ranges, and the request's policy and version metadata. The bundled replay fixtures use synthetic transcripts and pinned output hashes.

The adapter verifies native document indices over all messages. It requires the generated document title and exact cited text to match the selected source. Anthropic's reference leaves the character encoding unit unspecified. Both live calls and replay check Unicode scalar and UTF-16 offsets against the exact cited text in the selected document. A citation is accepted when exactly one distinct UTF-8 byte range matches. The checks use synthetic responses and offline replay. Anthropic's live character offsets and billing remain unverified. [Citation indices](https://platform.claude.com/docs/en/build-with-claude/citations#citation-indices) · [Messages API](https://platform.claude.com/docs/en/api/messages/create)

## Live authorization and budgets

Construct `LiveOptions` inside a trusted worker or server. Load the model, credential, and rate table there. Build the `grant` independently of the submitted request. It binds the exact approved scope, prompt, per-message free text, schema, and allowed evidence spans. The trusted scope also needs a separate outbound rule for `anthropic` that covers the source and field access. Read or publication permission alone gives no outbound grant. Authorization runs before request serialization. The adapter has no tools, sends only to the fixed Messages endpoint, and rejects redirects.

Set `metering.inputTokenCeiling` conservatively for the approved request, including provider-added prompt overhead. Use rates in nanoUSD per token, where USD 1 per million tokens equals 1,000 nanoUSD per token. Use the model's ordinary input, output, cache read, five-minute cache write, and one-hour cache write rates. The adapter reserves the ceiling and maximum output at the applicable rates before each attempt. Anthropic reports actual token use after generation. If usage exceeds the configured ceiling, the adapter reports the overrun and returns `budget_exhausted`. [Messages usage](https://platform.claude.com/docs/en/api/messages/create) · [Prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)

The original deadline and limits cover all attempts. Transient failures can retry up to three total attempts. Explicit Anthropic retry directives take precedence over the status fallback within those limits. A reported contract or monthly spend cap with no retry headers stops with `throttled`. A terminal HTTP 500 with a provider timeout type returns `timeout`. Provide an `AbortSignal` to cancel a call. A caller coordinating several calls can deduct `usage.budgetTokens` and `usage.budgetCostNanoUsd` from its remaining limits and pass its remaining time as `budget.timeoutMs`. `reportedTokens` and `reportedCostNanoUsd` are the amounts that can be calculated from usage fields at the configured rates. Unknown attempts are counted separately and retain the full reservation. A reported cache-write total without a TTL breakdown is charged against the budget at the higher cache-write rate. The budget totals record reservations and estimated spend for coordination. Provider billing is reconciled separately. [Anthropic errors and retry guidance](https://platform.claude.com/docs/en/api/errors#retries)

## Opt-in synthetic smoke

Live readiness is unverified. From this directory, set `CLAUDE_LIVE_SMOKE=1`, `ANTHROPIC_API_KEY`, `CLAUDE_MODEL_ID` to a pinned supported model, and `CLAUDE_SMOKE_RATES` to a JSON object with numeric `input`, `output`, `cacheRead`, `cacheWrite5m`, and `cacheWrite1h` rates in nanoUSD per token. Then run:

```sh
node src/smoke.ts
```

The smoke sends a hard-coded fictional report and checks structured extraction and native block citations. It prints only status and validation outcomes. The offline test runner never executes the smoke. A future Managed Agents integration needs its own provenance mapping. The Messages citation checks validate source locations and text. Semantic support is evaluated separately.
