# Reviewed Climate Wiki

Use Node.js 24. Run from `modules/wiki/`. Each successful run writes to a fresh directory.

~~~sh
node src/cli.ts render --request fixtures/render.json --out ./out/demo
node src/cli.ts render --request fixtures/render.json --out ./out/repeat
node src/cli.ts render --request fixtures/invalid/render.json --out ./out/bad-review
~~~

The first two commands replay the same approved, public synthetic snapshot and produce identical manifests and files. The third exits 3 with `analyzer_barrier`. Run `npm run verify -- modules/wiki` from the repository root. The module tests rebuild the bundled review through the public #9, #10 and #11 entry points. They walk the Wiki to the nature-disclosure dates, heat measurements and conflicted originals, and block a run after a valid citation is removed or original bytes are changed. The tests use recorded synthetic assessments and work offline.

## Public entry point

Call `render(request, output, base = process.cwd())` from `src/index.ts`. The CLI resolves input paths relative to the request file and the output relative to the current directory. The API resolves inputs against `base` and the output against the current directory. The caller supplies the approval pins from its authorized build.

| Request key | Purpose |
| --- | --- |
| `version` | `1`. |
| `scope`, `trustedScope` | Effective scope and independent grant with `read-evidence` and no outbound access. |
| `review` | Local #11 output `directory` and approved `contentDigest` from its successful build review. |
| `extractManifest` | The #9 manifest named by the #11 review's extract parent digest. It binds the exact schema and registry pins to that review. Keep its `claims.jsonl`, `evidence.jsonl` and `open-questions.jsonl` beside it for prior-generation comparisons that combine an as-of date advance with changes. They establish old native IDs and stay outside the Wiki. |
| `approval` | File pins `{ path, sha256 }` for the exact seed `schema`, `records`, `sources` and `reconciliation`. The reconciliation binds the registry to the authorized input root. |
| `navigation` | Optional independently approved file pin for an editorial navigation mapping. |
| `previous` | Optional file pin for the last approved output's `page-map.json`. Reconcile its accepted facts, row digests and exact original evidence. |
| `maxPageBytes` | Optional integer of at least 1,024, default 8,192. This is the maximum size of each rendered page in UTF-8. The approved schema is copied exactly at its original size. A heading and an indivisible fact or finding that cannot fit block the build. |

A successful result carries `status`, `runId`, `manifest`, `contentDigest` and counts. Exit 2 indicates an invalid request, policy or output path, exit 3 indicates a rejected handoff or failed integrity check, and exit 1 indicates an unexpected error. Reconciliation reads the written Markdown and its map before the staging directory is promoted. A failed run leaves the chosen output path absent. A prior generation can still be read after a correction.

The optional navigation JSON has `version: 1`, `pages`, `aliases` and `links`. Each page has a stable lowercase `slug`, `name`, one of `entities`, `topics`, `relations`, `metrics`, or `timeline` as its `area`, and its `claimIds`. Entity pages may include the approved `identityIds` used by native reviewed relations. Each accepted fragment is assigned to at most one primary page. Remaining fragments are grouped using their reviewed roles and dates. The organizer creates the final question pages. A link or directed alias has `from`, `to` and the accepted `claimIds` authorizing it. In an alias, the evidence must name both endpoints and the approved configuration identifies the pair as one institution. The organizer repoints links and records the legacy slug in `redirects`. A shared label across distinct pages is retained and reported as ambiguous. Missing alias endpoints and unresolved links have separate lint entries.

## Output

| Path | Contents |
| --- | --- |
| `wiki/_index.md` | Starting map followed by the catalog, with continuation links when a catalog section exceeds the configured page size. |
| `wiki/_schema.md`, `wiki/SKILL.md` | Exact approved seed and a fixed reader guide. |
| `wiki/escalations.md` | Ranked open questions and review findings with links and why each matters. Each disputed side has its own original evidence on the linked finding page. |
| `wiki/*.md` | Linked facts, dated replacements, earlier versions, metrics and final question dispositions. A missing approved document remains an open gap. |
| `page-map.json` | Ordered pages and byte ranges for headings, facts, aliases, summaries and links. Also includes accepted fragment inventory, question dispositions, redirects and exact citation locators. |
| `changes.json` | Added facts and citations, changed facts and lost citations with traceable correction or final question decisions. `reboundClaims` and `reboundCitations` pair old and new IDs after the as-of or history cutoff advances with unchanged access and approvals. |
| `lint.json` | Separate orphan, ambiguous alias, stale redirect, broken evidence, unresolved link and missing-document fields. Corrupt evidence aborts promotion and returns a `broken_evidence` error. |
| `manifest.json` | Deterministic candidate inventory and digests of every output. |

### Reading and scoping

Every rendered page carries its file digest. Each `spans` entry has a zero-based UTF-8 byte `offset`, `length`, and digest. Spans appear in display order. A heading span groups the following blocks up to the next heading. `refs` records the claim, citation, final question and finding IDs that govern that exact span. Aliases and redirects carry their own proof. Resolve `[[slug]]` through the page map. Recompute or omit a derived span when its references fall outside the reader's scope.

A citation maps to the original #6 registry by source ID, source digest, edition and revision, then by field and half-open UTF-8 byte range `[start, end)`. Verify the original field against the approved source row and confirm the extracted bytes with `quoteSha256`. The archive locator, when present, retains the input file, digest and pointer from that original source. `accepted: false` marks a citation carried only for a finding or a question. A resolved question requires independently accepted, surviving support for that question. Earlier editions and both independently reviewed sides remain available through their own cited sections and source links.

An explicitly superseded original remains available for a historical question. For a date-qualified question, the cited original must have appeared by that date and its replacement must come later. A boundary stated as “before” excludes that day. If a resolved handoff has no applicable accepted proof, the organizer stops before publishing.
