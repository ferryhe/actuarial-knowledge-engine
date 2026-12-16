# Climate archive import

Use Node.js 24. Run the synthetic example from this directory with a fresh output path.

~~~sh
node src/cli.ts import --request fixtures/import.json --out ./out/demo
~~~

Run `npm run verify -- adapters/climate` from the repository root. The CLI reads local files and needs no credentials. It prints one JSON result with the status, reconciliation filename, digest and counts on success. A failure sends a diagnostic to stderr and emits a result with no reconciliation. Exit codes are 0 for success, 2 for an invalid request or output path, 3 for a rejected archive, and 1 for an unexpected execution or I/O error.

## Input and public entry point

The request has version 1, a local `catalogPath`, the approved `inputRevision`, and the lowercase SHA-256 `catalogSha256` of the exact approved catalogue bytes. Get the revision and digest from the approved freeze. Keep the v2 catalogue and its sibling `archive/` directory frozen for the duration of the import. Relative catalogue paths in the CLI resolve from the request directory. Relative output paths resolve from the current directory.

Import `importArchive` and `ImportRequest` from `src/index.ts` to use the same import in-process. Supply the request, fresh output path, and optionally the base directory for resolving the catalogue path. The function returns the reconciliation. It validates all referenced files before staging, then promotes the completed output directory. Individual files and decompressed chunks are capped at 16 MiB.

The catalogue's `first` array is page zero. The zero-based row position `i` maps to page `Math.floor(i / 15)` and offset `i % 15`. Continuation pages must match their indexed edition, reference, source, country and day. The digest prefix in each chunk name covers decompressed JSON bytes. Search shards are checked and hashed.

## Output

| File | Contents |
| --- | --- |
| records.jsonl | One contracts/v1 Record for every update, event version and summary entry. The native key is `issue/ref` and the revision hashes the exact allowlisted entry. The `io.github.ferryhe.climate` extension includes that entry, edition month, original date and event period. |
| sources.jsonl | contracts/v1 Source rows for original extracts and publisher profiles. The Climate extension carries the citable archive key, page interval, original URLs, source and country, plus the input path, byte digest and JSON pointer. Evidence fields are `title`, `text`, `labels` and `citation` when present for an entry, and `name`, `original` and `text` for a profile. Text and public permissions come from validated fields and adapter policy. Archive keys remain available for entries with an empty URL list. |
| event-groups.jsonl | One row per group in supplied order, with the ordered record IDs of every version and the latest record ID. |
| links.jsonl | Original external URLs, Insight briefings, picks and public companions, and optional curated date reviews. Briefing picks and date reviews link to existing records and carry exact input locators. Search shards and Insight display copies contribute to the input inventory. |
| reconciliation.json | Counts, exact input byte and decompressed JSON SHA-256 digests by relative path, output byte digests, and the overall reconciliation digest. The same frozen input and request revision produce the same bytes. |

Dates in the common source contract use the edition month. Record dates keep declared publication days and effective event days, including explicit unknowns. The original entry keeps the exact printed date label, category, optional dates and URLs. An optional curated chunk must cover each group's latest record exactly once. Editorial status, dates, notes and linked updates remain in the link inventory with the review's as-of day. Original event records and calendar groups use the raw dates. Summary link metadata stays on its summary entry. The importer reads JSON and gzipped JSON only. Published HTTP(S) links remain strings and are never fetched.
