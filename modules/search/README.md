# Scoped Wiki and original reader

Run offline from this directory with Node.js 24.

~~~sh
node src/cli.ts index --request fixtures/index.json --out ./out/demo
node src/cli.ts index --request fixtures/invalid/index.json --out ./out/failed
~~~

The success fixture includes a long Wiki page, an earlier view, a later correction, a restricted row, bilingual profile aliases, and repeated UTF-8 prose in an original without an external URL. The failure fixture uses a mismatched fragment digest and exits 3. Run npm run verify -- modules/search from the repository root for an isolated CLI replay and tests.

## Build handoff

The public entry point is src/index.ts. Pass an IndexRequest and a fresh output directory to index, with an optional base for relative input paths. The CLI resolves paths relative to the request file and writes its output relative to the invocation directory.

| Request field | Input |
| --- | --- |
| version | 1 |
| scope and trustedScope | The requested contracts/v1 Scope and the grant supplied by the host. The grant covers the KB, input revision and root, cutoff, as-of date, allowed visibility, tools, and outbound rules. |
| provider | Optional provider name. A provider view uses the intersection of scope visibility and the provider grant. |
| archive | KB, input revision, input root, and SHA-256 pins for the original #6 records.jsonl and sources.jsonl. The caller supplies pins from the approved inventory for that root. |
| wiki | Optional SHA-256 pins for #12 page-map.json and the matching #11 accepted-fragments.jsonl, with the exact #12 renderScope. The Markdown lives alongside page-map.json under wiki/. |

A pin contains path and sha256. The #12 map pins its own Markdown files and block addresses. The reader checks the fragment digests and citation addresses against the actual #11 rows and pinned source registry. Confirmed source and record visibility plus field visibility and claim as-of determine what survives. A known later archive publication date bars its record. A published archive record with an unknown row date can still be read when the independently dated source edition establishes visibility. The evidence receipt retains the unknown row date. Scheduled future effective dates describe source content. Month and year precision use the final possible day at the cutoff.

The projection uses approved facts and their citation locators to generate headings, aliases, links, and section offsets. The Climate alias vocabulary comes from the public #7 profile. Editorial titles and slugs require every fact across the page and its continuations to be verified and visible. The original header must cite verified claims on that page. Historical projections use reviewed facts with proven dates and omit previously rendered summaries and question dispositions. To view a particular edition, supply its exact grant and use either its matching Wiki render or a pinned history render that covers it. For an unproven claim date the projection omits the claim. A broken stable identity or stale pinned fragment causes an explicit failure.

index-report.json contains a content digest, counts for the selected view, input hashes, and the paths, sizes, and SHA-256 pins of its files. Repeated builds of the same scope and inputs produce the same report digest. The caller that prepares an audited candidate in #14 can persist these pins with the trusted scope and resolved input inventory.

| Capability | Required mount |
| --- | --- |
| WikiHandle | index/wiki/scoped-map.json and its sections/ directory only. The handle contains view and a map pin. |
| OriginalHandle | index/originals/record-index.json and read access to the pinned original sources.jsonl. The handle contains view, an index pin, and the source path. The record index is generated directly from the original registry. |

The result from index supplies both handles when Wiki input is present. For an original-only build, omit wiki. The original mount uses no Wiki files. Mount only index/wiki/ and the reader code for Wiki-only evaluation. Its map and sections can be moved together. Select the view using the host's trusted scope and pins. A prior broader handle is rejected before its files are opened.

## Query handoff

Create a session with createQuery({ scope, trustedScope, provider, limits }). Supply integer limits for bytes, pages, hits, and sourceReads. Use one session per question. Separate sessions keep Wiki-only and original-only evaluation metrics distinct. Each function returns a typed Result with its status and ledger.

| Typed function | CLI verb | Query request member |
| --- | --- | --- |
| searchWiki(query, wiki, search) | search-wiki | wiki and search containing text, with optional offset and limit |
| readSection(query, wiki, section) | read-section | wiki and section containing slug and claimId from a scoped hit |
| searchRecords(query, originals, search) | search-records | originals and search containing text, with optional offset and limit |
| readEvidence(query, originals, evidence) | read-evidence | originals and evidence containing the selector, field, optional range and expected digests |

For a query CLI invocation put version, scope, trustedScope, limits, and the table's request members in a local JSON file. Pin the scoped map or record index with the corresponding index-report.json entry and copy its view into the handle. Pass the request and a fresh directory as in the index example. Each CLI query starts a fresh session and writes result.json.

In process, the question starts with the scoped map. A search returns matching section keys, the projected page catalog, and the total for the view. Use nextOffset for intentional pagination. Open a small number of sections and stop when you have the cited facts. readSection reads the corresponding header once per session and seeks to the requested byte address. Its citation locators identify candidate original ranges. A Wiki search or section read produces zero original reads and no EvidenceReceipt.

For direct source verification, supply a selector containing sourceId or the exact edition and ref. To verify a Wiki citation, pass its field, range containing start and end, and expected containing sourceDigest and quoteSha256. For repeated text in original-only mode, supply a range with text and a one-based occurrence to select exact non-overlapping occurrences in the named original field. Omit range to read the whole field. Ranges are half-open byte offsets into the UTF-8 encoding of the decoded original field. The resulting EvidenceReceipt also records the original JSONL line address and digest, input and source identity, date and archive location. A read with no external URL returns an empty urls array.

The #15 caller can use a provider-bound view to obtain its Markdown and citation locators and use successful readEvidence text for verification. Keep host receipts and ledger data with the audit. Section keys, scoped text, and citations all come from the same provider-authorized view. A separate provider view must be built for a narrower outbound grant.

The ledger counts actual map, header, section, record-index and JSONL source bytes read, including reads that fail integrity checks. One page means one opened Wiki header. It records emitted search hits, original row reads, the supplied limits, and accumulated operation time in milliseconds. Mounting files does not count as reading them. Each session can reuse its own validated map, record catalog, and page headers. Original reads always seek to a pinned JSONL line. The actual byte count includes the whole line read, including bytes outside the highlighted field. Measure #19's designated-source recall against a source ID declared before the search and compare it at the same hit limit for each path.

Statuses are ok, end, budget, unavailable, corrupt, denied and invalid. End also covers a miss within the authorized view, including a source absent from that view. A forbidden field, edition selector or scope returns denied. A depleted limit returns budget before the associated read or result emission. Invalid requests exit 2, denial or corruption exits 3, and unavailable inputs exit 4. Completed reads, exhaustion and normal end-of-results exit 0.
