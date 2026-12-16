# Climate answers

Use Node.js 24. From `modules/answer/` run each command with a fresh output directory.

```sh
node src/cli.ts ask --request fixtures/ask.json --out ./out/demo
node src/cli.ts replay --request fixtures/ask.json --out ./out/replay
```

The offline example reviews two counts against the fictional archive and returns 6 upcoming or ongoing and 4 strictly future. It uses pinned local replay data and needs no key. Run `npm run verify -- modules/answer` from the repository root.

## Host integration

Import `ask`, `replay` and `writeAnswer` from `src/index.ts`. Give each turn a unique `turnId` and bind the effective Climate scope before calling. The host supplies its independent `trustedScope` and a `currentScope()` callback returning the currently effective grant or `null` on revocation. An optional abort signal cancels an in-progress turn. Optional progress consists of stage names only.

- Supply the approved normalized registry pins and a #13 original-record index for that exact scope. For calendar counts, also supply the pinned catalog path and normalized archive directory. The original-only arm uses the detached original mount.
- To use `wiki-assisted`, supply an exact-scope #13 Wiki view or a #14 candidate directory and content digest. With a candidate, supply the corresponding approved-archive source pin if available. The Wiki is navigation. The arm reads original evidence and searches the independent record index even after a Wiki hit.
- A subsequent turn may pass the previous result's `context`. The module compares the scope digest and rechecks the exact original reference before using it to interpret a follow-up. A direct continuation needs newly read support for that original's referent. If several referents remain plausible, the turn asks for clarification. A count follow-up can inherit validated same-scope filters when its plan requests continuity. Scope and date basis remain request inputs. An earlier interpretive `dateBasis` can accompany a separately authorized original horizon for narrative retrieval. Calendar counts require the bound scope's local day.
- Configure a trusted replay recording callback for the #8 provider and an independent #11 replay callback for narrative review. `replay` reruns the whole request and can check an expected digest. The CLI accepts SHA-256-pinned recording banks keyed by the provider request digest, with relative paths resolved from the request file. CLI request files are trusted local configuration.
- All outputs are local. The turn keeps one deadline and model allowance across planning, drafting, independent review, and targeted repair. Callers can lower the default 30-second and eight-tool limits. There are at most two retrieval rounds and one targeted clause repair. The original search window uses the remaining budget. Unexamined matching records leave a typed limitation, and only independently reviewed evidence can appear in a verified subset.

## Outputs and comparison

`answer.json` is the scoped response envelope. Its `answers` are exact v1 `Answer` rows. Labels preserve the type and regulatory or observation status of each clause. `evidence.json` gives the checked original locations, source dates, source IDs and UTF-8 spans for released clauses or independently identified conflict sides. `calculations.json` retains the complete #7 derivation for every #11-recomputed count. The `contract/` directory contains verified v1 Answer, EvidenceSpan and QueryReceipt rows. `context.json` carries only the narrow follow-up state. `result-digest.json` seals the deterministic output.

For #19, keep the request, snapshot, recordings, reviewer, budgets and scope fixed across arms. Pass distinct turn IDs for distinct real dialogue turns, and reuse each turn ID for its replay. The original-only arm supports an index with every Wiki file detached. `trace.json` reports the arm, scope and snapshot digests, stop reason, Wiki navigation outcome, read and calculation tools, review digests, and #8 provider receipts. `reader` covers #13's query ledger. Registry validation, the #14 candidate inventory check, and #7 normalized archive reads occur outside that byte tally. Both execution and recomputation of the calendar are counted as tools. Replay makes zero network calls. The #11 public handoff does not expose attempt usage, so review is conservatively charged at its configured shared reservation and its usage is recorded as unknown. Measure run duration in the evaluator; elapsed time is excluded from the replay digest.

The frozen pilot can use a scoped local Wiki view with the actual approved snapshot while a full frozen Wiki candidate is unavailable. The original-only arm can use the same pinned originals independently. The synthetic #14 build provides a candidate integration exercise. For the frozen IPCC case, the normalizers record the exact dates in the native calendar metadata. The authorized original text fields lack the exact dates needed for narrative #11 citations. Preserve the resulting limitation and grade the native anchor dates independently.

## Wiki-only diagnostic

Call `diagnostic` from the evaluator with only its scoped Wiki view and search terms. It prepares selected Wiki sections, then creates `diagnostic-draft.json` from a separate Node permission-restricted process. The process can read its entry code and receive scoped Wiki data on stdin. Its filesystem grants exclude source files, the record index and any original cache. Optional local denial probes verify inaccessible paths without transferring their contents. The sealed draft includes page and claim IDs with `verified: false`. It has a distinct shape rejected by the v1 Answer contract. An independent grader may open original records after the draft is sealed.
