# Climate source extraction

From this directory, run either synthetic fixture with Node.js 24 and a fresh output path.

~~~sh
node src/cli.ts extract --request fixtures/extract.json --out ./out/demo
node src/cli.ts extract --request fixtures/invalid/extract.json --out ./out/bad-spans
~~~

The second command exits 3. Its coverage identifies an invented quote, a repeated quote without an interval, a forged part label, an unapproved field and a split UTF-8 character. Inspect the output without provider access. The growing source in the first example crosses part and batch boundaries. It also has a bilingual question whose candidate answer is in a different batch.

Run `npm run verify -- modules/extract` from the repository root. The CLI emits one JSON object with status, run ID, manifest path and content digest on runs that produce a manifest. Invalid requests and existing output paths exit 2. Input integrity, scope and incomplete batch checks exit 3. Unexpected failures exit 1. Diagnostics use fixed codes.

## Public API and approval

Import `extract` and `ExtractRequest` from `src/index.ts`. Pass the request, a fresh output directory and optionally a base directory for resolving input paths. CLI input paths are relative to the request file. Output paths are relative to the working directory. Keep original inputs and runs in the approved local work area.

The caller supplies a single effective contracts/v1 `scope` and an independently approved `trustedScope`, both with empty outbound grants. Set `scope.inputRoot` to the approved Climate catalogue SHA-256 and match its KB and input revision to the #6 reconciliation. Point `records`, `sources` and `reconciliation` at the actual #6 output files with their exact file-byte SHA-256 values. Point `schema` at the approved #7 `_schema.md` with its exact file-byte SHA-256. The standalone fixture uses a synthetic substitute. Each file reference has a `path` and a lowercase `sha256`. The adapter files must remain frozen for the run.

The extractor verifies these pins, source digests, record identities, inventory counts, catalogue identity, and scope before issuing a batch. Each record must link to its own #6 `extract/<record native key>` source at the same revision. Publisher `profile/` sources stand alone. The optional `sourceIds` allowlist narrows extraction to named IDs in the approved inventory. Language-model inputs contain exclusively the approved schema and authorized Source field ranges with control metadata. Record extensions remain outside the model input. Sources beyond the scope or explicit selection appear as rejected in coverage. Source-date visibility uses the entire stated precision and exact edition when requested. The as-of date of a proposal has its own provenance and role.

Set `limits.maxPartBytes` to at least 4 and `limits.maxBatchBytes` to at least that value. These limits count source text in UTF-8 bytes. Each batch belongs to one source revision and carries original offsets. The provider budget and metering in `provider` configure the separate Messages limits. `provider.replay` points to the exact canonical JSON file with a map from batch ID to `{ requestDigest, response }`. The provider model string identifies the recorded response. Use the provider receipt digest from the exact constrained request. There is no credential or live execution setting in this stage. A changed original, schema, scope, prompt or body requires a matching approved recording.

An empty replay map gives the planned batch IDs in the incomplete run's read receipts. For a new recording, use an all-zero digest and a null response for each listed batch. The next incomplete run produces `replay_mismatch` receipts with the exact expected request digests. Pin the completed replay file and run against a fresh output path.

The `ake-extract-2` prompt and response schema require `targetFactIndices` on each recorded question. Denominator questions use zero-based indices into the same response's `facts` for every unknown-denominator metric they address. A shared question can name multiple metrics. Standalone questions use an empty list. Rebinding an earlier recording requires adding the references and pinning the updated request digest from the provider receipt.

## Private output and downstream handoff

Pass the output directory and approved `manifest.json` content digest to downstream readers. The stage manifest identifies the scope and input pins and hashes every output file. Its `contentDigest` covers canonical manifest bytes with `contentDigest` and `runId` omitted. Before use, require manifest status `ok`, compare the pinned digest, and verify the listed file lengths and digests. A failed run stays inspectable. A clean rerun uses a fresh path and recomputes the same content digest for identical inputs and recordings.

| Output | Contents |
| --- | --- |
| `draft/<batch-id>.json` | Private extracted proposals, source/record identities and revisions, original archive locator, part locations, evidence and open questions. Entity names and aliases, relation endpoints and metric qualifiers live in the proposal rows. |
| `claims.jsonl` | contracts/v1 Claim rows. Text is the exact primary quote. Publication is draft. The `org.ake.extract` extension carries the fact kind, role, status, retained qualifications, primary evidence and the separate as-of evidence IDs. |
| `evidence.jsonl` | contracts/v1 EvidenceSpan rows. Join `sourceId` and `sourceDigest` to the approved original inventory and decode the half-open UTF-8 byte interval of the specified field. Original archive paths, pointer and page come from the #6 source locator. |
| `open-questions.jsonl` | contracts/v1 OpenQuestion rows with a nonblank prompt and priority reason. Bound questions carry sorted stable `targetClaimIds` in their extension and identity. Denominator questions must overlap each target metric's primary wording or its contiguous continuation in the same original statement. The extension preserves the approved candidate URLs and archive locators, including locators without URLs. |
| `coverage.jsonl` | One terminal row per inventoried source. Authorized fields show expected versus confirmed bytes. Empty sources have a reason. Scope rejections and extraction failures have distinct reason codes. |
| `read-receipts.jsonl` | One row per planned batch, with original part ranges and byte digests, the pinned provider receipt when available and any failure reason. |

Read completion requires worker-counted contiguous ranges matching the original field digest plus an exact tail returned for each part by a complete provider response. A model success status alone cannot finish a batch. An evidence quote must match its exact authorized range in that batch. The worker discards every proposal from a source revision if any of its batches fails. Verified part coverage checks the complete submitted bytes and the replay response. It cannot establish that a model understood every byte.

Claims, entities and relations remain proposals for downstream use. Status checks use the authorized original wording around the cited amount or legal predicate, including across part boundaries. Observed values keep their own status alongside forecast comparators. Adoption, a confirmed effective date, and being in force each require affirmative evidence. A source can confirm a future effective date before a rule enters into force. Date and qualifier checks can use contiguous citations in the same original field and retain each original span ID. Date roles use the original wording around the cited date, and calendar precision is preserved, including dates with abbreviated English months. Known denominators need a cited phrase identifying the measurement basis or establishing that a denominator is inapplicable. A missing metric denominator stays explicitly unknown and requires a source-linked question. Later batches leave earlier questions open for #10 to resolve. #11 independently checks that the original text supports the proposal and identifies missing or misleading facts. The extractor writes only to its fresh output path.
