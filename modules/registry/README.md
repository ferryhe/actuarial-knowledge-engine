# Access and scope registry

The registry resolves one immutable input revision for one trusted site and principal. The local Climate pilot continues to use its existing scope. This module provides the in-process boundary for a shared reader.

## Offline demo

Use Node.js 24. From `modules/registry/`, choose an unused output path.

```sh
node src/cli.ts resolve --request fixtures/resolve.json --out ./out/demo
node src/cli.ts resolve --request fixtures/invalid/resolve.json --out ./out/denied
```

The second command exits 3 with `site_kb` on stderr. The CLI reads its trusted configuration from the bundled `fixtures/policy/demo.json`. A successful run writes canonical `scope.json` and prints a JSON receipt with the run ID and manifest path. The run ID is the first 32 hex digits of the SHA-256 of `scope.json`. Malformed public input or an existing output directory exits 2.

Verify from the repository root with `npm run verify -- modules/registry`.

## In-process boundary

Import `createRegistry` and types from `src/index.ts`. Set up the registry with reviewed descriptor IDs for adapters, tools, domain rules and evaluation sets. Bind the reviewed Wiki readers by adapter ID in the second argument. Only the host sets the allowlist and the bindings. The synthetic `orchard` profile uses the same configuration contract as `climate` and `actuarial-ai`. Its approved Wiki adapter stub is exercised in the registry tests.

Call `registry.resolve(loadPolicy, request, previous?)` before the first use and whenever changing scope. The trusted host supplies a synchronous `loadPolicy` bound to the site and principal. On each invocation it supplies current grants, reviewed profiles and available or revoked revisions. This includes rechecks on a warm cache hit. The host owns authentication, policy freshness and the immutable revision storage. Request JSON accepts KB and revision selectors, the day, edition, record kinds, dimensions, tools and visibility. The version and day are required. Use a real Gregorian calendar day in `YYYY-MM-DD` format and UTC boundaries. An edition is an opaque ID in the pinned revision inventory.

A site defaults to its current revision. A host can declare `allowedRevisions` explicitly. Each read requires a matching server grant for the exact KB, revision and mode. Public access is capped at public data. Only local principals can read a candidate. Token principals can use their exact published grants. Follow-ups supply the prior live scope handle and the full intended request. The new scope must remain within the prior filters and permissions. A narrower request gets its own namespace and a trace with the previous namespace. Restart a turn explicitly to select a broader or different scope.

The scope artifact includes contract v1 `scope` fields, adapter and profile IDs, profile and policy digests, effective filters, revision mode, site, authorization class, role and UTC time basis. The namespace is a digest of these fields. Keep the live handle returned by `resolve` on the host and use it for `registry.queryWiki(scope, { tool, question, provider? }, sendPrompt?)`. For provider use, both the site and server must grant the provider’s visibility. The registry supplies the canonical prompt string to the host’s optional provider dispatcher after applying those visibility restrictions.

The adapter lists pinned Wiki metadata with per-claim and per-citation access, day and edition, plus record kind and dimensions on each claim. It receives only the eligible claim IDs when reading content for each page. Claim fields and citations must be attributable to that single claim. If the adapter supplies page-level editorial metadata or cannot certify claim-level content, omit that page from the adapter output. The registry projects an eligible page’s title, aliases, summary, count, score, snippets and citations anew from eligible claims. It excludes pages if the allowed claims cannot be matched to complete per-claim content and their approved source references. Queries over different effective scopes, providers or questions use distinct cached results.

Offline tests cover the permission matrix, reader and provider dispatch traces, revoked revisions after cache warmup, scope changes and an older edition that shares a page with a later correction. Server sessions, external providers and storage integration are exercised by their respective owners.
