# Audited local Wiki build

Run with Node.js 24 from this directory. Use separate fresh output directories for the examples.

```sh
node src/cli.ts plan --request fixtures/build.json --out ./out/preview
node src/cli.ts resume --request fixtures/build.json --out ./out/preview
node src/cli.ts build --request fixtures/build.json --out ./out/demo
node src/cli.ts build --request fixtures/failures/missing-read.json --out ./out/missing-read
```

The shipped example is a fictional archive with two originals. Extract proposes a coastal adaptation claim and Analyze adds a missed drainage finding. It uses the real Climate importer and offline recordings. The failure example exits 3 with `extract_coverage`. Its private failed extraction has a missing read and Resolve never starts. From the repository root run `npm run verify -- modules/pipeline`.

## Request and execution

Import `plan`, `build`, `resume` and `readCandidate` from `src/index.ts`. Each build function accepts a `BuildRequest`, an output directory, an optional base for resolving inputs, and trusted host options. The CLI resolves relative input paths against the request's directory. Read paths in the core stages are local and outbound grants in their scopes are empty.

| Input | What to pin |
| --- | --- |
| `scope` and `trustedScope` | Independent effective and authorized scopes with the same approved input root. The effective scope includes `read-evidence`. |
| `adapter` | An installed binding name, its native import request, independently approved raw member `files` pins, and the exact `expected` map of normalized output paths to SHA-256 hashes, including reconciliation. Each raw pin must match a unique reconciliation member by name and digest. |
| `schema`, `anchors`, optional `navigation` | Exact approved files. Each pin has a local `path` and lowercase `sha256`. |
| `extraction` and `review` | Model, per-response budget, metering and canonical JSON recording bank pin. Extraction keys by batch ID. Review keys by exact provider request digest. |
| `limits` | Extract part and batch bytes, Resolve question and local spend limits, and an optional maximum rendered page size. |

The CLI installs the Climate binding. It maps raw paths relative to the approved catalogue directory and names the catalogue member `catalog.json`. A trusted host can supply another binding in `BuildOptions.adapters` with its own `implementationDigest` and importer. Supply `member` on each raw file pin when the binding has no `memberName` mapping. Each logical member and each local path must be unique. The importer reads its native input and emits the shared registry and reconciliation. Controlled stages use the normalized `extract/<edition>/<ref>` and `profile/<edition>/<ref>` conventions. Resolve and Analyze currently accept the Climate KB. The alternate-key test uses different raw keys and edition/ref values in that KB. A second KB depends on the corresponding upstream stage support.

Plan runs import, verifies the sealed inventory, and uses the native extractor's offline census to record source IDs, part addresses, batch order and limits in `plan.json`. Build runs the same preflight and advances through Extract, Resolve, Analyze, Organize and index. Resolve starts after reconciliation of the observed extractor reads and their provider receipts. Organize starts after each planned batch's analysis receipt matches the observed part reads, and the native semantic review passes. Runs use sequential execution.

## Live extraction

A request without `live` runs offline. An operator can opt in to live extraction for batches without approved recordings. Set the `live` access classes and maximum calls, attempts per batch, tokens and nanoUSD. First run `plan` and review the immutable planned assignments and each `calls[].outboundDigest`. Separately approve a canonical grant with `version: 1` and an `approvals` object mapping each listed batch ID to its exact outbound digest. Pin the grant's canonical content digest in `live.grantDigest` and build at a fresh path with `--grant <grant.json>` and the Anthropic credential in the operator environment. The programmatic host supplies the same grant and credential in `BuildOptions.live`. The CLI uses `ANTHROPIC_API_KEY` only when processing an explicit live grant file. Review recordings remain mandatory for exact native Analyze requests.

Preflight measures the exact serialized provider request through an in-process capture transport. It counts every UTF-8 payload byte, including the instructions, schema and original parts, and adds 512 tokens for protocol framing. The configured input ceiling must cover that amount. The send boundary checks the same wire hash and length again. Before each transport attempt the coordinator durably reserves the configured input ceiling at the highest applicable input rate plus the maximum output tokens at the configured output rate. Reservations include retry and unknown outcomes and must fit all shared limits.

A completed live response becomes a private recording, then the real extractor checks that recording in its native replay mode. The private journal retains provider receipts, observed usage and the amounts reserved and accounted. A reported overage stops further transport, including on resume. This is a local bound for the visible request at the configured rates. Anthropic's own token-count endpoint also gives estimates. [Claude token counting](https://platform.claude.com/docs/en/build-with-claude/token-counting)

Resume reuses completed recordings and keeps unresolved transport reservations. A reservation left without a recorded outcome halts automatic retry for that batch. The injected transport tests exercise this provider path with fictional inputs and zero external calls.

## Candidate and recovery

`build-report.json`, `plan.json`, stage outputs and stage and provider receipts live in the private run root. A failed stage's event points to its retained diagnostics when available. The report records parent digests, extraction coverage counts, resolution spend and question counts, and the analyzer and Wiki results. Output is one JSON status line. Invalid input exits 2, rejected integrity or quality exits 3, transient run failures exit 4 and unexpected errors exit 1.

The completed `candidate/` directory is committed by one rename on the target volume. The coordinator verifies the typed runtime-file receipts through contracts/v1, checks the projected bytes against those receipts, verifies parents and preserves the sealed schema byte-for-byte. The local candidate is content-addressed by its pinned digest and each successful revision uses a new run root. Release activation and active pointers belong to the release operator. If the private report write fails after the candidate rename, the result carries `reportPending`. Resume verifies the committed candidate and restores the private report. With the same request and verified input bytes, an uncommitted run quarantines damaged private stage checkpoints, rebuilds them from verified predecessors and validates successors before reuse. It removes abandoned temporary staging directories and keeps the durable provider journal. Keep the request, input and code versions, approval pins and recordings for recovery.

## Reader and pilot handoff

Supply the committed directory, an independently recorded candidate digest and the trusted scope to `readCandidate`. It verifies the complete candidate and returns native #13 handles with paths resolved from the chosen mount. Candidate paths in `candidate.json` are relative. The scoped Wiki arm uses `index/wiki/` and its section files. It opens a query session without an original handle for Wiki-only measurements. The original arm uses `index/originals/`; there is no Wiki dependency. Candidate-mounted originals retain exact approved source rows and rebased JSONL line addresses. When an otherwise visible source row has fields outside the effective scope, the original handle needs a separately pinned `sources.jsonl` mount. Raw registry and review files stay in the private run area. Use separate query sessions for each arm.

For #15 verified answers and #19 comparisons keep the trusted adapter handoff at `stages/adapter/artifact/` with its original registry and reconciliation pins. The Climate count arm also needs the pinned external catalogue and chunks referenced by the same frozen import request. Bind the sealed `domains/climate/wiki/_schema.md` and `domains/climate/eval/pilot/cases.json` by SHA-256 when preparing the six-case pilot. A full frozen run additionally needs authorized #9/#11 recordings for those exact inputs and a corresponding sealed review anchor file. The bundled fixture demonstrates the reader and evaluator handoffs with fictional content.
