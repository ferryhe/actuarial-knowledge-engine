# Climate calendar

Run the synthetic example with Node.js 24 from this directory. Choose a fresh output directory.

~~~sh
node src/cli.ts query-calendar --request fixtures/query-calendar.json --out ./out/demo
~~~

From the repository root run `npm run verify -- domains/climate`. The bundled example uses a compact synthetic catalogue and its #6 handoff, so the command works offline without credentials.

## Request

Use a JSON object with `version: 1`. Provide the approved #6 handoff directory as `archiveDirectory` and its source catalogue as `catalogPath`. Supply the freeze's `inputRevision`, lowercase `catalogSha256`, and `reconciliationSha256` of the approved reconciliation file's exact bytes. Obtain the pins from the approved inputs and import, then carry them in the request independently of the files. Paths resolve from the request file in the CLI. The catalogue supplies edition order. The verified reconciliation binds it to the four handoff output files, which are checked before use. The query reads the compiled handoff and the catalogue. The dated source chunk remains available through the original evidence locators.

| Field | Example or values |
| --- | --- |
| `asOf` | `"2026-12-14"` for a local day, or `{"instant":"2026-12-15T04:59:59Z","timeZone":"America/New_York"}` to derive the day. An instant needs an explicit UTC offset and a time zone. |
| `edition` | `{"mode":"all"}` (default), `{"mode":"exact","id":"2026-10-4a"}`, or `{"mode":"as-known-by","id":"2026-10-4a"}`. |
| `period` | `all`, `upcoming` (default), `strictly-future`, `past`, or `uncertain`. The Climate profile also supplies English and Chinese aliases. |
| `filters` | Optional `source`, `country`, and `category`, combined with AND. `{"source":"欧洲财务报告咨询组","country":"BE","category":"截止日期"}` selects EFRAG deadline records from the Belgian source. The country describes provenance. `ZZ` denotes Global / Unclassified. |
| `page` | A positive integer starting at 1. Each page displays at most 15 rows. |

For programmatic use import `query_calendar`, `QueryRequest` and `climateProfile` from `src/index.ts`. The asynchronous query accepts a request and a base directory, defaulting to the current directory, then returns the receipt.

## Receipt

Exact edition selects the first supplied matching version. All editions selects the last supplied version per group. As-known-by keeps versions up to and including the requested catalogue edition and selects the last supplied version within that scope. Filters apply to these selections. The local as-of day is independent of the edition cutoff.

Expired and superseded rows are past, even if they carry a future date. Open rows without a complete archive calendar date are uncertain. A dated row stays upcoming through the end day. Strictly future includes upcoming rows with a start day after the local day.

The CLI writes `query-receipt.json` and prints a JSON result with its filename, SHA-256 and full `selectedCount`. The receipt records approval pins, normalized filters, period totals across the filtered population, category totals for the selected period and parallel lists of full native keys and record IDs. Display rows follow the upstream calendar order by date, original date label and title, with stable original group order for ties. Each display row carries its archive date label, supported date role and provenance including the original archive pointer and digest. Date roles describe the sourced milestone and retain qualifications from the original. Date roles apply to the record’s own date. A confirmed start refers to its verified schedule. When the source records only an event ending, the event-end row carries that day in end and leaves start empty. An explicit ending with a partial date keeps its label and leaves both ISO dates empty. A completion target records a planned end. An explicit programme or submission date can carry its own role in the PUBLICATION category. The ordinary calendar uses the original archive dates. Strictly future uses the known start from the same receipt. The application-start role identifies when a rule applies to the cited scope. An undated WATCH without a more specific sourced milestone uses the watch role. An explicitly named expert review with a complete interval uses the expert-review-open role for the start of that review window. A deadline can establish a feedback or submission date. Local legal force needs independent evidence.

Unavailable or mismatched handoff files produce a diagnostic, a nonzero exit and a machine-readable failure result with `receipt: null`. Exit codes are 0 for success, 2 for an invalid request or output path, 3 for a rejected archive, and 1 for an unexpected failure. The output path must be fresh.

The domain-owned [Wiki schema](wiki/_schema.md) and [six frozen evaluation cases](eval/pilot/cases.json) define the pilot's evidence requirements. Query execution reads data and creates its receipt under the requested output directory.
